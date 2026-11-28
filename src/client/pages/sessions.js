/* Sessions page — the archive-first session manager. It lists host sessions
 * through `sessions.list`, filters/groups them locally per page, archives or
 * unarchives the selection through `sessions.archive` / `sessions.unarchive`,
 * and expands a row into a bounded `sessions.detail` panel with a Details and
 * an Activity view. There is deliberately no delete action: the host exposes
 * no public session deletion capability, so the page states that instead of
 * inventing one. */
(function sessionsPage() {
  const PAGE_SIZE = 50
  const SEARCH_DEBOUNCE_MS = 250
  const CLOCK_TICK_MS = 60_000
  const GROUP_RENDER_LIMIT = 50
  const FAILURE_LIST_LIMIT = 20

  const style = {
    section: { display: 'flex', flexDirection: 'column', gap: 12, padding: '8px 0', fontSize: 13, lineHeight: '22px', color: 'var(--dsw-alias-label-primary, #0f1115)' },
    row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
    muted: { color: 'var(--dsw-alias-label-secondary, #61666b)', fontSize: 12 },
    faint: { color: 'var(--dsw-alias-label-tertiary, #81858c)', fontSize: 12 },
    mono: { fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)', fontSize: 11, wordBreak: 'break-all' },
    input: {
      flex: '1 1 260px',
      minWidth: 180,
      padding: '5px 8px',
      font: 'inherit',
      color: 'inherit',
      background: 'var(--dsw-alias-settings-card-fill, transparent)',
      border: '1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .16))',
      borderRadius: 'var(--dsw-radius-sm, 8px)',
    },
    tabs: { display: 'flex', gap: 4, flexWrap: 'wrap' },
    tab: (active) => ({
      padding: '4px 10px',
      font: 'inherit',
      fontSize: 12,
      cursor: 'pointer',
      color: active ? 'var(--dsw-alias-label-primary, #0f1115)' : 'var(--dsw-alias-label-secondary, #61666b)',
      background: active ? 'var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, .06))' : 'transparent',
      border: `1px solid ${active ? 'var(--dsw-alias-border-l2, rgba(0, 0, 0, .16))' : 'transparent'}`,
      borderRadius: 'var(--dsw-radius-sm, 8px)',
      fontWeight: active ? 600 : 400,
    }),
    column: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 },
    titleCell: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 },
    titleButton: { padding: 0, border: 'none', background: 'transparent', color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '42ch' },
    rowMeta: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
    badges: { display: 'flex', flexWrap: 'wrap', gap: 4 },
    toolbarSpacer: { flex: '1 1 auto' },
    panelBody: { display: 'flex', flexDirection: 'column', gap: 12 },
    list: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 },
    listItem: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '4px 0', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, .04))' },
    bar: { height: 4, borderRadius: 2, background: 'var(--dsw-alias-state-business-primary, #4176e6)' },
    barTrack: { flex: '1 1 80px', maxWidth: 200, height: 4, borderRadius: 2, background: 'var(--dsw-alias-border-l1, rgba(0, 0, 0, .06))' },
    noticeList: { margin: '4px 0 0', paddingLeft: 18, fontSize: 12 },
    identity: { display: 'flex', flexDirection: 'column', gap: 2 },
  }

  /** The host does not hand plugins a current-session id; accept one when a
   * slight embedding passes it, then fall back to a session id spelled in the
   * page URL. Empty means "unknown", never "none". */
  function resolveCurrentSessionId(props) {
    if (props !== null && typeof props === 'object' && typeof props.currentSessionId === 'string' && props.currentSessionId.length > 0) {
      return props.currentSessionId
    }
    try {
      const haystack = `${window.location.pathname}${window.location.search}${window.location.hash}`
      const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|session-[0-9A-Za-z-]{8,})/.exec(haystack)
      if (match !== null) return match[1]
    } catch {
      // Non-browser rendering (build-time evaluation) has no location.
    }
    return ''
  }

  /** @param {string} source @param {Function} t @returns {string} */
  function updatedSourceLabel(source, t) {
    if (source === 'last-prompt') return t('sessions.updatedLastPrompt')
    if (source === 'title') return t('sessions.updatedTitle')
    return t('sessions.updatedCreated')
  }

  /** @param {number | null} value @param {Function} t @returns {string} */
  function sizeText(value, t) {
    return typeof value === 'number' && Number.isFinite(value) ? ACC.fmt.bytes(value) : t('sessions.unknownSize')
  }

  /**
   * Paged feed: one generation per filter change, appending later pages, with
   * stale responses and unmount aborts ignored.
   * @param {{ query: string, archived: boolean, currentSessionId: string }} filters
   */
  function useSessionFeed(filters) {
    const [state, setState] = useState({ status: 'loading', items: [], total: 0, hasMore: false, page: 0, moreBusy: false, error: null, meta: null })
    const generation = useRef(0)
    const controllerRef = useRef(null)
    const filterKey = `${filters.query}\u0000${filters.archived}\u0000${filters.currentSessionId}`

    const load = useCallback(
      async (page, append) => {
        const token = generation.current + 1
        generation.current = token
        if (controllerRef.current !== null) controllerRef.current.abort()
        const controller = new AbortController()
        controllerRef.current = controller
        setState((previous) =>
          append
            ? { ...previous, moreBusy: true }
            : { status: 'loading', items: [], total: 0, hasMore: false, page: 0, moreBusy: false, error: null, meta: null },
        )
        try {
          const data = await ACC.api(
            'sessions.list',
            {
              query: filters.query,
              archived: filters.archived,
              page,
              limit: PAGE_SIZE,
              ...(filters.currentSessionId.length > 0 ? { currentSessionId: filters.currentSessionId } : {}),
            },
            { signal: controller.signal },
          )
          if (token !== generation.current) return
          setState((previous) => ({
            status: 'ready',
            items: append ? [...previous.items, ...data.items] : data.items,
            total: typeof data.total === 'number' ? data.total : 0,
            hasMore: data.hasMore === true,
            page: typeof data.page === 'number' ? data.page : page,
            moreBusy: false,
            error: null,
            meta: data,
          }))
        } catch (error) {
          if (token !== generation.current || (error && error.name === 'AbortError')) return
          setState((previous) => ({ ...previous, status: 'error', error, moreBusy: false }))
        }
      },
      [filterKey],
    )

    useEffect(() => {
      load(1, false)
      return () => {
        if (controllerRef.current !== null) controllerRef.current.abort()
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [filterKey])

    const loadMore = useCallback(() => {
      if (state.moreBusy || !state.hasMore) return
      load(state.page + 1, true)
    }, [load, state.moreBusy, state.hasMore, state.page])

    const reload = useCallback(() => load(1, false), [load])
    return { ...state, loadMore, reload }
  }

  /** @param {{ kind: string, t: Function }} props */
  function KindBadge(props) {
    const label = props.t(`sessions.kind${props.kind.charAt(0).toUpperCase()}${props.kind.slice(1)}`)
    const tone = props.kind === 'subagent' ? 'warn' : props.kind === 'fork' ? 'info' : 'neutral'
    return h(C.Badge, { tone }, label)
  }

  /** @param {{ mode: string, ids: string[], t: Function, busy: boolean, onCancel: Function, onConfirm: Function }} props */
  function BatchConfirm(props) {
    const archive = props.mode === 'archive'
    return h(
      C.Modal,
      { title: props.t(archive ? 'sessions.archiveConfirmTitle' : 'sessions.unarchiveConfirmTitle'), onClose: props.onCancel },
      h('p', { style: { margin: 0 } }, props.t(archive ? 'sessions.archiveConfirm' : 'sessions.unarchiveConfirm', { count: props.ids.length })),
      h(
        C.Toolbar,
        null,
        h(C.Btn, { tone: 'primary', onClick: props.onConfirm, disabled: props.busy }, props.busy ? props.t('sessions.batchRunning') : props.t('common.confirm')),
        h(C.Btn, { tone: 'ghost', onClick: props.onCancel, disabled: props.busy }, props.t('common.cancel')),
      ),
    )
  }

  /** @param {{ outcome: any, t: Function, busy: boolean, onRetry: Function }} props */
  function BatchOutcome(props) {
    const outcome = props.outcome
    if (outcome === null || outcome === undefined) return null
    if (outcome.error !== undefined) {
      return h(
        C.Notice,
        { tone: 'danger' },
        props.t('sessions.batchRejected', { code: String(outcome.error.code || 'error'), message: String(outcome.error.message || '') }),
      )
    }
    const result = outcome.result || {}
    const ok = typeof result.ok === 'number' ? result.ok : 0
    const failed = typeof result.failed === 'number' ? result.failed : 0
    const failures = Array.isArray(result.results) ? result.results.filter((entry) => entry.ok !== true) : []
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
      h(C.Notice, { tone: failed > 0 ? 'warn' : 'success' }, failed > 0 ? props.t('sessions.resultMixed', { ok, failed }) : props.t('sessions.resultAllOk', { ok })),
      failures.length > 0
        ? h(
            'ul',
            { style: style.noticeList },
            failures.slice(0, FAILURE_LIST_LIMIT).map((entry) =>
              h(
                'li',
                { key: String(entry.id) },
                h('span', { style: style.mono }, String(entry.id)),
                ` · ${String(entry.code || 'error')} · ${String(entry.message || '')}`,
                Array.isArray(entry.activity) && entry.activity.length > 0 ? ` · ${entry.activity.join(', ')}` : '',
              ),
            ),
          )
        : null,
      failures.length > 0
        ? h(C.Btn, { onClick: props.onRetry, disabled: props.busy }, props.t('sessions.retryFailed'))
        : null,
    )
  }

  /** @param {{ row: any, t: Function }} props */
  function StatusBadges(props) {
    const row = props.row
    const t = props.t
    const badges = []
    if (row.isCurrent === true) badges.push(h(C.Badge, { key: 'current', tone: 'info' }, t('sessions.badgeCurrent')))
    if (row.running === 'running') badges.push(h(C.Badge, { key: 'running', tone: 'success' }, t('sessions.badgeRunning')))
    else if (row.running === 'idle') badges.push(h(C.Badge, { key: 'idle', tone: 'neutral' }, t('sessions.badgeIdle')))
    else badges.push(h(C.Badge, { key: 'not-live', tone: 'neutral', title: t('sessions.runningSourceNote') }, t('sessions.badgeNotLive')))
    if (row.origin === 'subagent') badges.push(h(C.Badge, { key: 'subagent', tone: 'warn' }, t('sessions.badgeSubagent')))
    if (row.archived === true) badges.push(h(C.Badge, { key: 'archived', tone: 'warn' }, t('sessions.badgeArchived')))
    if (row.pinned === true) badges.push(h(C.Badge, { key: 'pinned', tone: 'neutral' }, t('sessions.badgePinned')))
    return h('div', { style: style.badges }, badges)
  }

  /**
   * One session table. `C.Table` owns the grid; the expanded detail panel is
   * rendered directly under the table because the shared table cannot host a
   * per-row panel.
   * @param {{ rows: any[], t: Function, selected: Set<string>, expandedId: string | null, onToggle: Function, onToggleAll: Function, onExpand: Function, expandedRow: any }} props
   */
  function SessionTable(props) {
    const t = props.t
    const allSelected = props.rows.length > 0 && props.rows.every((row) => props.selected.has(row.id))
    const columns = [
      {
        key: 'select',
        align: 'center',
        label: h('input', {
          type: 'checkbox',
          checked: allSelected,
          onChange: props.onToggleAll,
          'aria-label': allSelected ? t('sessions.selectNone') : t('sessions.selectAll'),
        }),
        render: (row) =>
          h('input', {
            type: 'checkbox',
            checked: props.selected.has(row.id),
            onChange: () => props.onToggle(row.id),
            'aria-label': `${t('sessions.colSelect')} ${row.id}`,
          }),
      },
      {
        key: 'title',
        label: t('sessions.colTitle'),
        render: (row) =>
          h(
            'div',
            { style: style.titleCell },
            h(
              'button',
              {
                type: 'button',
                style: style.titleButton,
                onClick: () => props.onExpand(row.id),
                title: row.id,
                'aria-expanded': props.expandedId === row.id,
              },
              row.titleAvailable === true && typeof row.title === 'string' ? row.title : t('sessions.untitled'),
            ),
            h('div', { style: style.rowMeta }, h('span', { style: style.mono }, String(row.id))),
            h(StatusBadges, { row, t }),
          ),
      },
      {
        key: 'workspace',
        label: t('sessions.colWorkspace'),
        render: (row) => (row.workspace !== null && row.workspace !== undefined ? String(row.workspace.title) : t('sessions.ungrouped')),
      },
      {
        key: 'updated',
        label: t('sessions.colUpdated'),
        render: (row) =>
          h(
            'span',
            { title: `${ACC.fmt.dateTime(row.updatedAt)} · ${updatedSourceLabel(row.updatedAtSource, t)}` },
            ACC.fmt.relTime(row.updatedAt),
          ),
      },
      { key: 'size', label: t('sessions.colSize'), align: 'right', render: (row) => sizeText(row.sizeBytes, t) },
      {
        key: 'detail',
        label: t('sessions.colDetail'),
        align: 'right',
        render: (row) =>
          h(
            C.Btn,
            { tone: 'ghost', onClick: () => props.onExpand(row.id), title: props.expandedId === row.id ? t('sessions.collapse') : t('sessions.expand') },
            props.expandedId === row.id ? '▾' : '▸',
          ),
      },
    ]
    return h(
      'div',
      { style: style.column },
      h(C.Table, { columns, rows: props.rows, rowKey: 'id', empty: null }),
      props.expandedRow === null || props.expandedRow === undefined
        ? null
        : h(DetailPanel, { row: props.expandedRow, t, onClose: () => props.onExpand(props.expandedRow.id) }),
    )
  }

  /**
   * Inline detail panel: lazy `sessions.detail` read with Details and Activity
   * views. Every block either shows real numbers or its unavailable reason.
   * @param {{ row: any, t: Function, onClose: Function }} props
   */
  function DetailPanel(props) {
    const t = props.t
    const [view, setView] = useState('detail')
    const detailState = ACC.useAsync((context) => ACC.api('sessions.detail', { sessionId: props.row.id }, context), [props.row.id])

    /** @param {{ block: any, title: string, children?: any }} options */
    function sectionTitle(block, title) {
      return h('div', { style: { fontWeight: 600, marginTop: 4 } }, title, typeof block.total === 'number' ? h('span', { style: style.faint }, ` · ${block.total}`) : null)
    }

    /** @param {any} block @param {string} title @returns {any} */
    function unavailableNotice(block, title) {
      return h(
        C.Notice,
        { tone: 'warn' },
        `${title}：${t('common.unavailable')} · ${t('sessions.noteReason', { reason: String(block.reason || '') })}`,
      )
    }

    if (detailState.status === 'loading') return h(C.Loading, { label: t('sessions.detailLoading') })
    if (detailState.status === 'error') {
      return h(C.ErrorBox, { error: detailState.error, onRetry: detailState.reload, label: t('sessions.detailFailed') })
    }
    const detail = detailState.data
    if (detail === null || typeof detail !== 'object' || detail.available !== true) {
      return h(C.Notice, { tone: 'warn' }, t('sessions.detailUnavailable', { reason: String(detail && detail.reason ? detail.reason : t('common.unknown')) }))
    }
    const session = detail.session || {}
    const stats = detail.stats || { available: false, reason: t('common.unknown') }
    const toolUsage = detail.toolUsage || { available: false, reason: t('common.unknown') }
    const web = detail.web || { available: false, reason: t('common.unknown') }
    const files = detail.files || { available: false, reason: t('common.unknown') }
    const lineage = detail.lineage || { available: false, reason: t('common.unknown') }
    const references = detail.references || { available: false, reason: t('common.unknown') }
    const scan = detail.eventScan || { available: false, reason: t('common.unknown') }

    const detailRows = [
      { label: t('sessions.detailId'), value: h('span', { style: style.mono }, String(session.id || props.row.id)) },
      { label: t('sessions.detailSize'), value: sizeText(session.sizeBytes, t) },
      {
        label: t('sessions.detailEventCount'),
        value: typeof session.eventCount === 'number' ? String(session.eventCount) : t('sessions.detailEventUnknown'),
      },
      { label: t('sessions.detailCreated'), value: ACC.fmt.dateTime(session.createdAt) },
      { label: t('sessions.detailUpdated'), value: `${ACC.fmt.dateTime(session.updatedAt)}（${updatedSourceLabel(session.updatedAtSource, t)}）` },
      { label: t('sessions.detailWorkspace'), value: session.workspace ? String(session.workspace.title) : t('sessions.ungrouped') },
      { label: t('sessions.detailCwd'), value: h('span', { style: style.mono }, String(session.cwd || '—')) },
      { label: t('sessions.detailParent'), value: session.parentSessionId ? h('span', { style: style.mono }, String(session.parentSessionId)) : '—' },
      { label: t('sessions.detailStatus'), value: h(StatusBadges, { row: session, t }) },
      { label: t('sessions.detailFormat'), value: session.formatStatus ? String(session.formatStatus) : '—' },
    ]

    const statsRows = []
    if (stats.available === true) {
      const numeric = [
        ['sessions.statsTurns', stats.turns],
        ['sessions.statsSteps', stats.steps],
        ['sessions.statsUserMessages', stats.userMessages],
        ['sessions.statsHumanMessages', stats.humanUserMessages],
        ['sessions.statsInjectedMessages', stats.injectedUserMessages],
        ['sessions.statsReplies', stats.replies],
        ['sessions.statsInterrupted', stats.interruptedReplies],
        ['sessions.statsToolCalls', stats.toolCalls],
        ['sessions.statsToolErrors', stats.toolErrors],
      ]
      for (const [key, value] of numeric) {
        if (typeof value === 'number') statsRows.push({ label: t(key), value: ACC.fmt.num(value) })
      }
      const attachments = stats.attachments
      if (attachments !== null && typeof attachments === 'object' && attachments.available === true) {
        statsRows.push({ label: t('sessions.statsAttachments'), value: t('sessions.statsAttachmentsValue', { images: attachments.images, files: attachments.files }) })
      } else {
        statsRows.push({ label: t('sessions.statsAttachments'), value: `${t('common.unavailable')}（${String((attachments && attachments.reason) || '')}）` })
      }
    }

    /** @param {any} block @param {string} title @param {any} body */
    function renderBlock(block, title, body) {
      if (block.available !== true) return unavailableNotice(block, title)
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, sectionTitle(block, title), body)
    }

    const lineageBody = h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
      h(
        'div',
        { style: style.row },
        h(C.Badge, { tone: lineage.complete === true ? 'success' : 'warn' }, lineage.complete === true ? t('sessions.lineageComplete') : t('sessions.lineageIncomplete', { id: String(lineage.unresolvedParentId || '—') })),
        lineage.truncated === true ? h('span', { style: style.faint }, t('sessions.lineageTruncated', { max: 100 })) : null,
      ),
      (lineage.parents || []).length > 0
        ? h(
            'div',
            { style: style.column },
            h('div', { style: style.faint }, t('sessions.lineageParents')),
            h(
              'ul',
              { style: style.list },
              lineage.parents.map((node) =>
                h(
                  'li',
                  { key: `p-${node.id}`, style: style.listItem },
                  h(KindBadge, { kind: node.kind, t }),
                  h('span', null, node.titleAvailable === true ? String(node.title) : t('sessions.untitled')),
                  h('span', { style: style.mono }, String(node.id)),
                  h(C.Badge, { tone: node.archived === true ? 'warn' : 'neutral' }, node.archived === true ? t('sessions.badgeArchived') : node.running === 'running' ? t('sessions.badgeRunning') : t('sessions.badgeNotLive')),
                ),
              ),
            ),
          )
        : null,
      (lineage.children || []).length > 0
        ? h(
            'div',
            { style: style.column },
            h('div', { style: style.faint }, t('sessions.lineageChildren')),
            h(
              'ul',
              { style: style.list },
              lineage.children.map((node) =>
                h(
                  'li',
                  { key: `c-${node.id}`, style: style.listItem },
                  h(KindBadge, { kind: node.kind, t }),
                  h('span', null, node.titleAvailable === true ? String(node.title) : t('sessions.untitled')),
                  h('span', { style: style.mono }, String(node.id)),
                ),
              ),
            ),
          )
        : null,
      (lineage.parents || []).length === 0 && (lineage.children || []).length === 0 ? h('div', { style: style.muted }, t('sessions.lineageEmpty')) : null,
      h('div', { style: style.faint }, t('sessions.lineageNote')),
    )

    const detailView = h(
      'div',
      { style: style.panelBody },
      h(C.KeyValues, { items: detailRows }),
      scan.available === true
        ? h(
            'div',
            { style: style.faint },
            scan.truncated === true
              ? t('sessions.eventScanTruncated', { scanned: scan.scanned, total: scan.eventCount, bound: scan.bound })
              : t('sessions.eventScan', { scanned: scan.scanned, total: scan.eventCount }),
          )
        : h(C.Notice, { tone: 'warn' }, `${t('common.unavailable')}：${String(scan.reason || '')}`),
      lineage.available === true ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, sectionTitle(lineage, t('sessions.lineageTitle')), lineageBody) : unavailableNotice(lineage, t('sessions.lineageTitle')),
      references.available === true ? null : unavailableNotice(references, t('sessions.referencesTitle')),
    )

    const activityView = h(
      'div',
      { style: style.panelBody },
      stats.available === true
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, sectionTitle(stats, t('sessions.statsTitle')), h(C.KeyValues, { items: statsRows }))
        : unavailableNotice(stats, t('sessions.statsTitle')),
      stats.source === 'listEvents' ? h(C.Notice, { tone: 'info' }, t('sessions.statsSourceListEvents')) : null,
      stats.source === 'projection' ? h(C.Notice, { tone: 'info' }, t('sessions.statsSourceProjection')) : null,
      stats.source === 'events' ? h('div', { style: style.faint }, t('sessions.statsSourceEvents')) : null,
      renderBlock(
        toolUsage,
        t('sessions.toolUsageTitle'),
        (toolUsage.items || []).length === 0
          ? h('div', { style: style.muted }, t('sessions.toolUsageEmpty'))
          : h(
              'ul',
              { style: style.list },
              (toolUsage.items || []).map((entry) => {
                const maxCount = (toolUsage.items || []).reduce((max, item) => (item.count > max ? item.count : max), 1)
                return h(
                  'li',
                  { key: String(entry.name), style: style.listItem },
                  h('span', { style: { ...style.mono, flex: '0 0 auto' } }, String(entry.name)),
                  h('span', { style: style.barTrack }, h('span', { style: { ...style.bar, display: 'block', width: `${Math.max(4, Math.round((entry.count / maxCount) * 100))}%` } })),
                  h('span', { style: { flex: '0 0 auto' } }, ACC.fmt.num(entry.count)),
                )
              }),
              toolUsage.truncated === true ? h('div', { style: style.faint }, t('sessions.capTools', { max: 100 })) : null,
            ),
      ),
      renderBlock(
        web,
        t('sessions.webTitle'),
        (web.items || []).length === 0
          ? h('div', { style: style.muted }, t('sessions.webEmpty'))
          : h(
              'ul',
              { style: style.list },
              (web.items || []).map((entry, index) =>
                h(
                  'li',
                  { key: `w-${index}`, style: style.listItem },
                  h(C.Badge, { tone: 'neutral' }, String(entry.tool)),
                  typeof entry.query === 'string' ? h('span', { style: style.mono }, t('sessions.webQuery', { query: entry.query })) : null,
                  typeof entry.url === 'string' ? h('span', { style: style.mono }, t('sessions.webUrl', { url: entry.url })) : null,
                ),
              ),
              web.truncated === true ? h('div', { style: style.faint }, t('sessions.capWeb', { max: 50 })) : null,
            ),
      ),
      renderBlock(
        files,
        t('sessions.filesTitle'),
        (files.items || []).length === 0
          ? h('div', { style: style.muted }, t('sessions.filesEmpty'))
          : h(
              'ul',
              { style: style.list },
              (files.items || []).map((entry, index) =>
                h(
                  'li',
                  { key: `f-${index}`, style: style.listItem },
                  h('span', { style: style.mono }, String(entry.path)),
                  h('span', { style: style.faint }, t('sessions.fileTool', { tool: String(entry.tool) })),
                  h(C.Badge, { tone: entry.confirmed === true ? 'success' : 'warn' }, entry.confirmed === true ? t('sessions.fileConfirmed') : t('sessions.fileUnknown')),
                ),
              ),
              files.truncated === true ? h('div', { style: style.faint }, t('sessions.capFiles', { max: 200 })) : null,
            ),
      ),
      Array.isArray(detail.caveats) && detail.caveats.length > 0
        ? h('div', { style: style.column }, h('div', { style: style.faint }, t('sessions.caveats')), h('ul', { style: style.noticeList }, detail.caveats.map((caveat, index) => h('li', { key: `c-${index}` }, String(caveat)))))
        : null,
    )

    return h(
      C.Card,
      {
        title: `${t('sessions.detailTitle')} · ${typeof session.title === 'string' ? session.title : t('sessions.untitled')}`,
        className: 'acc-session-detail',
        actions: h(
          C.Toolbar,
          null,
          h('button', { type: 'button', style: style.tab(view === 'detail'), onClick: () => setView('detail'), 'aria-pressed': view === 'detail' }, t('sessions.viewDetail')),
          h('button', { type: 'button', style: style.tab(view === 'activity'), onClick: () => setView('activity'), 'aria-pressed': view === 'activity' }, t('sessions.viewActivity')),
          h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.close')),
        ),
      },
      view === 'detail' ? detailView : activityView,
    )
  }

  /**
   * Collapsible workspace group: real per-workspace counts come from the host
   * response; only the requested number of rows is rendered at once.
   * @param {{ group: any, t: Function, selected: Set<string>, expandedId: string|null, onToggle: Function, onToggleAll: Function, onExpand: Function }} props
   */
  function WorkspaceGroup(props) {
    const [expandedGroup, setExpandedGroup] = useState(false)
    const group = props.group
    const shown = expandedGroup ? group.items : group.items.slice(0, GROUP_RENDER_LIMIT)
    const expandedRow = props.expandedId === null ? null : group.items.find((row) => row.id === props.expandedId) || null
    return h(
      C.Card,
      {
        title: group.title === null ? props.t('sessions.ungrouped') : String(group.title),
        subtitle: `${props.t('sessions.groupCount', { count: group.total })} · ${props.t('sessions.groupLoaded', { loaded: group.items.length, total: group.total })}`,
      },
      group.items.length === 0
        ? h('div', { style: style.muted }, props.t('sessions.groupEmpty'))
        : h(
            'div',
            { style: style.column },
            h(SessionTable, {
              rows: shown,
              t: props.t,
              selected: props.selected,
              expandedId: props.expandedId,
              onToggle: props.onToggle,
              onToggleAll: () => props.onToggleAll(shown.map((row) => row.id)),
              onExpand: props.onExpand,
              expandedRow: expandedRow !== null && shown.some((row) => row.id === expandedRow.id) ? expandedRow : null,
            }),
            group.items.length > GROUP_RENDER_LIMIT
              ? h(
                  C.Btn,
                  { tone: 'ghost', onClick: () => setExpandedGroup((value) => !value) },
                  expandedGroup ? props.t('sessions.collapse') : `${props.t('sessions.groupLoaded', { loaded: shown.length, total: group.items.length })} · ${props.t('sessions.colDetail')}`,
                )
              : null,
          ),
    )
  }

  /** @param {{ t: Function, navigate?: Function }} props */
  function SessionsPage(props) {
    const t = props.t
    const currentSessionId = useMemo(() => resolveCurrentSessionId(props), [props && props.currentSessionId])
    const [tab, setTab] = useState('all')
    const [view, setView] = useState('flat')
    const [input, setInput] = useState('')
    const [query, setQuery] = useState('')
    const [selected, setSelected] = useState(() => new Set())
    const [expandedId, setExpandedId] = useState(null)
    const [confirm, setConfirm] = useState(null)
    const [busy, setBusy] = useState(false)
    const [outcome, setOutcome] = useState(null)
    const [, setTick] = useState(0)

    useEffect(() => {
      const timer = setTimeout(() => setQuery(input.trim()), SEARCH_DEBOUNCE_MS)
      return () => clearTimeout(timer)
    }, [input])
    useEffect(() => {
      const timer = setInterval(() => setTick((value) => value + 1), CLOCK_TICK_MS)
      return () => clearInterval(timer)
    }, [])

    const filters = useMemo(() => ({ query, archived: tab === 'archived', currentSessionId }), [query, tab, currentSessionId])
    const feed = useSessionFeed(filters)
    const summary = ACC.useAsync((context) => ACC.api('sessions.summary', {}, context), [])

    useEffect(() => {
      setSelected(new Set())
      setExpandedId(null)
    }, [query, tab])

    const items = feed.items
    const selectedIds = useMemo(() => [...selected].filter((id) => items.some((row) => row.id === id)), [selected, items])
    const allSelected = items.length > 0 && items.every((row) => selected.has(row.id))

    const toggleOne = useCallback((id) => {
      setSelected((previous) => {
        const next = new Set(previous)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
    }, [])

    const toggleAll = useCallback((ids) => {
      setSelected((previous) => {
        const list = ids !== undefined ? ids : items.map((row) => row.id)
        const every = list.length > 0 && list.every((id) => previous.has(id))
        const next = new Set(previous)
        for (const id of list) {
          if (every) next.delete(id)
          else next.add(id)
        }
        return next
      })
    }, [items])

    const toggleExpand = useCallback((id) => {
      setExpandedId((current) => (current === id ? null : id))
    }, [])

    const runBatch = useCallback(
      async (mode, ids) => {
        if (ids.length === 0) return
        setBusy(true)
        setConfirm(null)
        try {
          const result = await ACC.api(mode === 'archive' ? 'sessions.archive' : 'sessions.unarchive', { ids })
          setOutcome({ mode, result })
          const failed = Array.isArray(result.failedIds) ? result.failedIds : []
          setSelected(new Set(failed))
          feed.reload()
        } catch (error) {
          setOutcome({ mode, error })
        } finally {
          setBusy(false)
        }
      },
      [feed],
    )

    const groups = useMemo(() => {
      const map = new Map()
      for (const row of items) {
        const key = row.workspace ? String(row.workspace.id) : '__ungrouped__'
        let bucket = map.get(key)
        if (bucket === undefined) {
          bucket = { id: key, title: row.workspace ? String(row.workspace.title) : null, items: [], total: 0 }
          map.set(key, bucket)
        }
        bucket.items.push(row)
      }
      const meta = feed.meta || {}
      for (const entry of Array.isArray(meta.workspaces) ? meta.workspaces : []) {
        const bucket = map.get(String(entry.id))
        if (bucket !== undefined) bucket.total = typeof entry.count === 'number' ? entry.count : bucket.items.length
      }
      const ungrouped = map.get('__ungrouped__')
      if (ungrouped !== undefined) ungrouped.total = meta.ungrouped && typeof meta.ungrouped.count === 'number' ? meta.ungrouped.count : ungrouped.items.length
      return [...map.values()].sort((left, right) => right.total - left.total)
    }, [items, feed.meta])

    const expandedRow = expandedId === null ? null : items.find((row) => row.id === expandedId) || null
    const manualRetryIds = outcome !== null && outcome.result !== undefined ? outcome.result.failedIds : null
    const remaining = Math.max(0, feed.total - items.length)

    const toolbar = h(
      'div',
      { style: style.column },
      h(
        'div',
        { style: style.row },
        h(
          'div',
          { style: style.tabs, role: 'tablist', 'aria-label': t('sessions.tabAria') },
          h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'all', style: style.tab(tab === 'all'), onClick: () => setTab('all') }, t('sessions.tabAll')),
          h('button', { type: 'button', role: 'tab', 'aria-selected': tab === 'archived', style: style.tab(tab === 'archived'), onClick: () => setTab('archived') }, t('sessions.tabArchived')),
        ),
        h(
          'div',
          { style: style.tabs, 'aria-label': t('sessions.viewAria') },
          h('button', { type: 'button', style: style.tab(view === 'flat'), onClick: () => setView('flat'), 'aria-pressed': view === 'flat' }, t('sessions.viewFlat')),
          h('button', { type: 'button', style: style.tab(view === 'workspace'), onClick: () => setView('workspace'), 'aria-pressed': view === 'workspace' }, t('sessions.viewWorkspace')),
        ),
        h('span', { style: style.toolbarSpacer }),
        h('span', { style: style.muted }, t('sessions.selected', { count: selectedIds.length })),
        h(C.Btn, { onClick: () => runBatch(tab === 'archived' ? 'unarchive' : 'archive', selectedIds), disabled: busy || selectedIds.length === 0 || (feed.meta && feed.meta.archive && feed.meta.archive.available === false) }, tab === 'archived' ? t('sessions.unarchiveAction') : t('sessions.archiveAction')),
        h(C.Btn, { tone: 'ghost', onClick: feed.reload, disabled: feed.status === 'loading' }, t('common.refresh')),
      ),
      h(
        'div',
        { style: style.row },
        h('input', {
          type: 'search',
          style: style.input,
          value: input,
          placeholder: t('sessions.searchPlaceholder'),
          'aria-label': t('sessions.searchAria'),
          onChange: (event) => setInput(event.target.value),
        }),
        input.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: () => setInput('') }, t('sessions.searchClear')) : null,
        items.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: () => toggleAll(), disabled: items.length === 0 }, allSelected ? t('sessions.selectNone') : t('sessions.selectAll')) : null,
      ),
      h(
        'div',
        { style: style.row },
        h(
          'span',
          { style: style.faint },
          feed.status === 'ready' ? `${t('sessions.loadedCount', { loaded: items.length, total: feed.total })} · ${feed.meta && feed.meta.search && feed.meta.search.mode === 'fulltext' ? t('sessions.searchModeFulltext') : t('sessions.searchModeTitleId')}` : '',
        ),
        feed.meta && feed.meta.search && feed.meta.search.fulltext && feed.meta.search.fulltext.available === false ? h('span', { style: style.faint }, t('sessions.searchFulltextDisabled')) : null,
        feed.meta && feed.meta.search && feed.meta.search.titleIndex && feed.meta.search.titleIndex.complete === false && query.length > 0
          ? h('span', { style: style.faint }, t('sessions.searchCoverage', { covered: feed.meta.search.titleIndex.covered, total: feed.meta.search.titleIndex.total }))
          : null,
        currentSessionId.length === 0 ? h('span', { style: style.faint }, t('sessions.currentHint')) : null,
      ),
    )

    // The module never offers deletion, so the explanation must appear even
    // while the summary request is still loading or has failed.
    const deleteUnavailable = !(summary.status === 'ready' && summary.data && summary.data.delete && summary.data.delete.available === true)
    const banner = h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      deleteUnavailable ? h(C.Notice, { tone: 'info' }, t('sessions.deleteNotice')) : null,
      feed.meta && feed.meta.archive && feed.meta.archive.available === false
        ? h(C.Notice, { tone: 'warn' }, t('sessions.archiveUnavailable', { reason: String(feed.meta.archive.reason || '') }))
        : null,
      summary.status === 'ready' && summary.data && summary.data.archive && summary.data.archive.available === false
        ? h(C.Notice, { tone: 'warn' }, t('sessions.archiveUnavailable', { reason: String(summary.data.archive.reason || '') }))
        : null,
      h(BatchOutcome, { outcome, t, busy, onRetry: () => { if (manualRetryIds !== null) runBatch(outcome.mode, manualRetryIds) } }),
    )

    if (feed.status === 'loading') return h('div', { style: style.section }, banner, toolbar, h(C.Loading, { label: t('sessions.loading') }))
    if (feed.status === 'error') {
      return h('div', { style: style.section }, banner, toolbar, h(C.ErrorBox, { error: feed.error, onRetry: feed.reload, label: t('sessions.loadFailed') }))
    }

    if (items.length === 0) {
      const emptyTitle = query.length > 0 ? t('sessions.emptySearch', { query }) : tab === 'archived' ? t('sessions.emptyArchived') : t('sessions.emptyAll')
      const emptyHint = query.length > 0 ? t('sessions.emptySearchHint') : tab === 'archived' ? t('sessions.emptyArchivedHint') : t('sessions.emptyAllHint')
      return h('div', { style: style.section }, banner, toolbar, h(C.Empty, { title: emptyTitle, hint: emptyHint }))
    }

    const body =
      view === 'workspace'
        ? h(
            'div',
            { style: style.column },
            groups.map((group) =>
              h(WorkspaceGroup, {
                key: group.id,
                group,
                t,
                selected,
                expandedId,
                onToggle: toggleOne,
                onToggleAll: toggleAll,
                onExpand: toggleExpand,
              }),
            ),
            feed.hasMore
              ? h('div', { style: style.row }, h(C.Btn, { onClick: feed.loadMore, disabled: feed.moreBusy }, feed.moreBusy ? t('sessions.loadingMore') : t('sessions.loadMore', { remaining })))
              : h('div', { style: style.faint }, t('sessions.allLoaded', { total: feed.total })),
          )
        : h(
            'div',
            { style: style.column },
            h(SessionTable, {
              rows: items,
              t,
              selected,
              expandedId,
              onToggle: toggleOne,
              onToggleAll: () => toggleAll(),
              onExpand: toggleExpand,
              expandedRow,
            }),
            feed.hasMore
              ? h('div', { style: style.row }, h(C.Btn, { onClick: feed.loadMore, disabled: feed.moreBusy }, feed.moreBusy ? t('sessions.loadingMore') : t('sessions.loadMore', { remaining })))
              : h('div', { style: style.faint }, t('sessions.allLoaded', { total: feed.total })),
          )

    return h(
      'div',
      { style: style.section },
      banner,
      toolbar,
      h(
        'div',
        { style: style.column },
        h('div', { style: style.row }, h('h3', { style: { margin: 0, fontSize: 13 } }, t('sessions.title')), h('span', { style: style.faint }, t('sessions.description'))),
        h('span', { style: style.faint }, t('sessions.sizeGenerationNote')),
      ),
      body,
      confirm === null
        ? null
        : h(BatchConfirm, {
            mode: confirm.mode,
            ids: confirm.ids,
            t,
            busy,
            onCancel: () => setConfirm(null),
            onConfirm: () => runBatch(confirm.mode, confirm.ids),
          }),
    )
  }

  ACC.registerPage({
    id: 'sessions',
    titleKey: 'nav.sessions',
    order: 30,
    render: (props) => h(SessionsPage, props),
  })
})()
