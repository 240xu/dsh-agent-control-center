/* Sessions page — the archive-first session manager.
 *
 * It lists host sessions through `sessions.list`, filters/groups them locally
 * per page, archives or unarchives the selection through `sessions.archive` /
 * `sessions.unarchive`, and expands a row into a bounded `sessions.detail`
 * panel with a Details and an Activity view. There is deliberately no delete
 * action: the host exposes no public session deletion capability, so the page
 * states that instead of inventing one.
 *
 * Layout: the settings column is ~360px wide, so the session list is a record
 * list (each row is a stacked block with an inline detail panel) rather than a
 * wide table, and the toolbar keeps a fixed row order so switching tabs,
 * views or typing a query never reflows the page. */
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
    faint: { color: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary, #81858c))', fontSize: 11 },
    mono: { fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)', fontSize: 11, wordBreak: 'break-all' },
    column: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 },
    badges: { display: 'flex', flexWrap: 'wrap', gap: 4 },
    panelBody: { display: 'flex', flexDirection: 'column', gap: 12 },
    list: { listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 6 },
    listItem: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '4px 0', borderBottom: '1px solid var(--dsw-alias-border-l1, rgba(0, 0, 0, .04))' },
    barTrack: { flex: '1 1 80px', maxWidth: 180, height: 6, borderRadius: 999, background: 'var(--dsw-alias-border-l2, rgba(0,0,0,.1))', overflow: 'hidden' },
    bar: { height: '100%', borderRadius: 999, background: 'var(--dsw-alias-state-business-primary, #4176e6)' },
    noticeList: { margin: '4px 0 0', paddingLeft: 18, fontSize: 12 },
    sessionRow: {
      display: 'flex',
      flexDirection: 'column',
      gap: 3,
      padding: '8px 10px',
      borderBottom: '0.5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1))',
    },
    statCell: {
      display: 'flex',
      flexDirection: 'column',
      gap: 2,
      padding: '8px 10px',
      border: '.5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .1))',
      borderRadius: 'var(--dsw-radius-sm, 8px)',
    },
    clamp: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' },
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

  /** Pick the singular/plural key for a count. @param {number} count @param {string} one @param {string} many */
  function plural(count, one, many) {
    return count === 1 ? one : many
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
    // Set by an explicit refresh: the server may answer from a 2-second snapshot,
    // and the user asked for now, not for the snapshot.
    const refreshRef = useRef(false)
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
          const forced = refreshRef.current
          refreshRef.current = false
          const data = await ACC.api(
            'sessions.list',
            {
              query: filters.query,
              archived: filters.archived,
              page,
              limit: PAGE_SIZE,
              // The Refresh button must bypass the 2s corpus snapshot; paging keeps using it.
              ...(forced ? { refresh: true } : {}),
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
    /** Explicit refresh: bypass the server's short-lived snapshot for one request. */
    const refresh = useCallback(() => {
      refreshRef.current = true
      load(1, false)
    }, [load])
    return { ...state, loadMore, reload, refresh }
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
      {
        title: props.t(archive ? 'sessions.archiveConfirmTitle' : 'sessions.unarchiveConfirmTitle'),
        tone: 'warning',
        onClose: props.onCancel,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { tone: 'ghost', onClick: props.onCancel, disabled: props.busy }, props.t('common.cancel')),
          h(
            C.Btn,
            { tone: 'primary', onClick: props.onConfirm, disabled: props.busy },
            props.busy
              ? props.t('sessions.batchRunning')
              : props.t(
                  plural(props.ids.length, archive ? 'sessions.archiveCtaOne' : 'sessions.unarchiveCtaOne', archive ? 'sessions.archiveCtaMany' : 'sessions.unarchiveCtaMany'),
                  { count: props.ids.length },
                ),
          ),
        ),
      },
      h('p', { style: { margin: 0 } }, props.t(plural(props.ids.length, archive ? 'sessions.archiveConfirmOne' : 'sessions.unarchiveConfirmOne', archive ? 'sessions.archiveConfirmMany' : 'sessions.unarchiveConfirmMany'), { count: props.ids.length })),
      h(C.Notice, { tone: 'info' }, props.t(archive ? 'sessions.archiveScope' : 'sessions.unarchiveScope')),
    )
  }

  /**
   * Batch result: one line per affected session plus a retry that only resends
   * the failed ids. Nothing is hidden behind a single aggregate number.
   * @param {{ outcome: any, t: Function, busy: boolean, onRetry: Function, onDismiss: Function }} props
   */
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
    const results = Array.isArray(result.results) ? result.results : []
    const failures = results.filter((entry) => entry.ok !== true)
    const successes = results.filter((entry) => entry.ok === true)
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 6 }, role: 'status', 'aria-live': 'polite' },
      h(C.Notice, { tone: failed > 0 ? 'warn' : 'success' }, failed > 0 ? props.t('sessions.resultMixed', { ok, failed }) : props.t('sessions.resultAllOk', { ok })),
      results.length > 0
        ? h(
            'ul',
            { style: style.noticeList },
            successes.slice(0, FAILURE_LIST_LIMIT).map((entry) =>
              h('li', { key: `ok-${String(entry.id)}` }, h('span', { style: { color: 'var(--acc-success-text, #15803d)' } }, '✓ '), h('span', { style: style.mono }, String(entry.id)), ` · ${props.t('sessions.resultItemOk')}`),
            ),
            failures.slice(0, FAILURE_LIST_LIMIT).map((entry) =>
              h(
                'li',
                { key: `fail-${String(entry.id)}` },
                h('span', { style: { color: 'var(--acc-danger-text, #b42318)' } }, '✗ '),
                h('span', { style: style.mono }, String(entry.id)),
                ` · ${String(entry.code || 'error')} · ${String(entry.message || '')}`,
                Array.isArray(entry.activity) && entry.activity.length > 0 ? ` · ${entry.activity.join(', ')}` : '',
              ),
            ),
            results.length > FAILURE_LIST_LIMIT * 2 ? h('li', null, props.t('sessions.resultClipped', { shown: Math.min(results.length, FAILURE_LIST_LIMIT * 2), total: results.length })) : null,
          )
        : null,
      failures.length > 0
        ? h(
            'div',
            { className: 'acc-row', style: { gap: 6 } },
            h(C.Btn, { onClick: props.onRetry, disabled: props.busy }, props.busy ? props.t('sessions.batchRunning') : props.t('sessions.retryFailedOnly', { count: failures.length })),
            h(C.Btn, { tone: 'ghost', onClick: props.onDismiss }, props.t('sessions.dismissResult')),
          )
        : h(C.Btn, { tone: 'ghost', onClick: props.onDismiss }, props.t('sessions.dismissResult')),
    )
  }

  /**
   * Collapsed explanation panel: the first screen belongs to the toolbar and the
   * list, so implementation notes and limitations live behind one summary line.
   * @param {{ t: Function, items: string[] }} props
   */
  function AboutPanel(props) {
    const [open, setOpen] = ACC.useState(false)
    if (props.items.length === 0) return null
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
      h(
        'button',
        {
          type: 'button',
          onClick: () => setOpen((value) => !value),
          'aria-expanded': open,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '6px',
            padding: 0,
            border: 0,
            background: 'transparent',
            color: 'inherit',
            font: 'inherit',
            fontSize: '11px',
            cursor: 'pointer',
            textAlign: 'left',
          },
        },
        h('span', { 'aria-hidden': 'true' }, open ? '▾' : '▸'),
        h('span', { className: 'acc-muted' }, `${props.t('sessions.about')} - ${props.t('sessions.aboutSummary')}`),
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

  /** @param {{ row: any, t: Function }} props */
  function StatusBadges(props) {
    const row = props.row
    const t = props.t
    const badges = []
    if (row.isCurrent === true) badges.push(h(C.Badge, { key: 'current', tone: 'info' }, t('sessions.badgeCurrent')))
    if (row.running === 'running') badges.push(h(C.Badge, { key: 'running', tone: 'success' }, t('sessions.badgeRunning')))
    else if (row.running === 'idle') badges.push(h(C.Badge, { key: 'idle', tone: 'neutral' }, t('sessions.badgeIdle')))
    else badges.push(h(C.Badge, { key: 'not-live', tone: 'neutral', title: t('sessions.runningSourceNote') }, t('sessions.badgeNotLive')))
    if (row.archived === true) badges.push(h(C.Badge, { key: 'archived', tone: 'warn' }, t('sessions.badgeArchived')))
    if (row.pinned === true) badges.push(h(C.Badge, { key: 'pinned', tone: 'neutral' }, t('sessions.badgePinned')))
    return h('div', { style: style.badges }, badges)
  }

  /**
   * One session row: checkbox + expandable title + facts. The detail panel is
   * rendered directly under its own row, so an expanded session never jumps to
   * the bottom of the list.
   * @param {{ row: any, t: Function, selected: boolean, expanded: boolean, onToggle: Function, onExpand: Function, selectedIds: string[] }} props
   */
  function SessionRow(props) {
    const row = props.row
    const t = props.t
    return h(
      'div',
      { style: style.sessionRow, 'data-selected': props.selected ? 'true' : 'false' },
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px', alignItems: 'flex-start' } },
        h('input', {
          type: 'checkbox',
          checked: props.selected,
          onChange: () => props.onToggle(row.id),
          'aria-label': `${t('sessions.colSelect')} ${row.titleAvailable === true && typeof row.title === 'string' ? row.title : row.id}`,
          style: { marginTop: '3px', flex: '0 0 auto' },
        }),
        h(
          'button',
          {
            type: 'button',
            onClick: () => props.onExpand(row.id),
            'aria-expanded': props.expanded,
            title: row.id,
            'aria-label': `${props.expanded ? t('sessions.collapse') : t('sessions.expand')}: ${row.titleAvailable === true && typeof row.title === 'string' ? row.title : t('sessions.untitled')} (${String(row.id).slice(-8)})`,
            style: {
              flex: '1 1 auto',
              minWidth: 0,
              display: 'flex',
              alignItems: 'baseline',
              gap: '6px',
              padding: 0,
              border: 0,
              background: 'transparent',
              color: 'inherit',
              font: 'inherit',
              fontWeight: 500,
              textAlign: 'left',
              cursor: 'pointer',
            },
          },
          h('span', { 'aria-hidden': 'true' }, props.expanded ? '▾' : '▸'),
          h(
            'span',
            {
              style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
              lang: row.titleAvailable === true && typeof row.title === 'string' && ACC.l10n.hasCjk(row.title) ? 'zh' : undefined,
            },
            row.titleAvailable === true && typeof row.title === 'string' ? row.title : t('sessions.untitled'),
          ),
        ),
      ),
      h(
        'div',
        { style: { ...style.row, gap: '6px', paddingLeft: '24px' } },
        h(StatusBadges, { row, t }),
        row.origin && row.origin !== 'user' ? h(KindBadge, { kind: row.origin, t }) : null,
      ),
      h(
        'div',
        { style: { ...style.row, gap: '8px', paddingLeft: '24px' } },
        h('span', { style: { ...style.mono, ...style.clamp, maxWidth: '150px' }, title: String(row.id) }, String(row.id)),
        h(
          'span',
          { style: style.faint, lang: row.workspace && ACC.l10n.hasCjk(row.workspace.title) ? 'zh' : undefined },
          row.workspace !== null && row.workspace !== undefined ? String(row.workspace.title) : t('sessions.ungrouped'),
        ),
        h('span', { style: style.faint, title: `${ACC.l10n.dateTime(row.updatedAt, t)} · ${updatedSourceLabel(row.updatedAtSource, t)}` }, ACC.l10n.relTime(row.updatedAt, t)),
        h('span', { style: style.faint }, sizeText(row.sizeBytes, t)),
      ),
      props.expanded ? h(DetailPanel, { row, t, onClose: () => props.onExpand(row.id) }) : null,
    )
  }

  /**
   * Inline detail panel: lazy `sessions.detail` read with Details and Activity
   * views. Activity statistics are two-column cards; every block either shows
   * real numbers or its unavailable reason.
   * @param {{ row: any, t: Function, onClose: Function }} props
   */
  function DetailPanel(props) {
    const t = props.t
    const [view, setView] = useState('detail')
    const detailState = ACC.useAsync((context) => ACC.api('sessions.detail', { sessionId: props.row.id }, context), [props.row.id])

    /** @param {any} block @param {string} title */
    function unavailableNotice(block, title) {
      return h(
        C.Notice,
        { tone: 'warn' },
        `${title}: ${t('common.unavailable')}`,
        ACC.l10n.host('sessions.blockUnavailable', block.reason) ? h('span', null, ` · ${ACC.l10n.host('sessions.blockUnavailable', block.reason)}`) : null,
        ACC.l10n.raw(t('sessions.rawHostText'), block.reason),
      )
    }

    if (detailState.status === 'loading') return h(C.Loading, { label: t('sessions.detailLoading') })
    if (detailState.status === 'error') return h(C.ErrorBox, { error: detailState.error, onRetry: detailState.reload, label: t('sessions.detailFailed') })
    const detail = detailState.data
    if (detail === null || typeof detail !== 'object' || detail.available !== true) {
      return h(
        C.Notice,
        { tone: 'warn' },
        t('sessions.detailUnavailableGeneric'),
        ACC.l10n.raw(t('sessions.rawHostText'), detail && detail.reason ? String(detail.reason) : ''),
      )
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
      { label: t('sessions.detailEventCount'), value: typeof session.eventCount === 'number' ? String(session.eventCount) : t('sessions.detailEventUnknown') },
      { label: t('sessions.detailCreated'), value: ACC.l10n.dateTime(session.createdAt, t) },
      {
        label: t('sessions.detailUpdated'),
        value: `${ACC.l10n.dateTime(session.updatedAt, t)} (${updatedSourceLabel(session.updatedAtSource, t)})`,
      },
      { label: t('sessions.detailWorkspace'), value: session.workspace ? String(session.workspace.title) : t('sessions.ungrouped') },
      { label: t('sessions.detailCwd'), value: h('span', { style: style.mono }, String(session.cwd || '—')) },
      { label: t('sessions.detailParent'), value: session.parentSessionId ? h('span', { style: style.mono }, String(session.parentSessionId)) : '—' },
      { label: t('sessions.detailStatus'), value: h(StatusBadges, { row: session, t }) },
      { label: t('sessions.detailFormat'), value: session.formatStatus ? String(session.formatStatus) : '—' },
    ]

    /** Two-column stat cards for the activity view. */
    const statCards = []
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
        if (typeof value !== 'number') continue
        statCards.push(h('div', { key, style: style.statCell }, h('span', { style: style.faint }, t(key)), h('strong', null, ACC.fmt.num(value))))
      }
      const attachments = stats.attachments
      statCards.push(
        h(
          'div',
          { key: 'attachments', style: style.statCell },
          h('span', { style: style.faint }, t('sessions.statsAttachments')),
          attachments !== null && typeof attachments === 'object' && attachments.available === true
            ? h('strong', null, t('sessions.statsAttachmentsValue', { images: attachments.images, files: attachments.files }))
            : h('span', { style: style.faint }, `${t('common.unavailable')}（${String((attachments && attachments.reason) || '')}）`),
        ),
      )
    }

    /** @param {any} block @param {string} title @param {any} body */
    function renderBlock(block, title, body) {
      if (block.available !== true) return unavailableNotice(block, title)
      return h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('div', { style: { fontWeight: 500, fontSize: 12 } }, title, typeof block.total === 'number' ? h('span', { style: style.faint }, ` · ${block.total}`) : null),
        body,
      )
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
                  h('span', { style: { minWidth: 0, ...style.clamp }, lang: node.title && ACC.l10n.hasCjk(node.title) ? 'zh' : undefined }, node.titleAvailable === true ? String(node.title) : t('sessions.untitled')),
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
                  h('span', { style: { minWidth: 0, ...style.clamp }, lang: node.title && ACC.l10n.hasCjk(node.title) ? 'zh' : undefined }, node.titleAvailable === true ? String(node.title) : t('sessions.untitled')),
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
        : h(C.Notice, { tone: 'warn' }, `${t('common.unavailable')}: ${String(scan.reason || '')}`),
      lineage.available === true ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } }, h('div', { style: { fontWeight: 500, fontSize: 12 } }, t('sessions.lineageTitle')), lineageBody) : unavailableNotice(lineage, t('sessions.lineageTitle')),
      references.available === true ? null : unavailableNotice(references, t('sessions.referencesTitle')),
    )

    const toolMax = (toolUsage.items || []).reduce((max, item) => (item.count > max ? item.count : max), 1)
    const activityView = h(
      'div',
      { style: style.panelBody },
      stats.available === true
        ? h(
            'div',
            { style: style.column },
            h('div', { style: { fontWeight: 500, fontSize: 12 } }, t('sessions.statsTitle'), h('span', { style: style.faint }, ` · ${t('sessions.statsCardsHint')}`)),
            h('div', { className: 'acc-grid-2' }, statCards),
          )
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
              (toolUsage.items || []).map((entry) =>
                h(
                  'li',
                  { key: String(entry.name), style: style.listItem },
                  h('span', { style: { ...style.mono, flex: '0 0 auto', maxWidth: '120px', ...style.clamp } }, String(entry.name)),
                  h('span', { style: style.barTrack, role: 'img', 'aria-label': `${String(entry.name)}: ${ACC.fmt.num(entry.count)}` }, h('span', { style: { ...style.bar, display: 'block', width: `${Math.max(4, Math.round((entry.count / toolMax) * 100))}%` } })),
                  h('span', { style: { flex: '0 0 auto' } }, ACC.fmt.num(entry.count)),
                ),
              ),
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
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 10, marginTop: 6, padding: '10px', border: '.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))', borderRadius: 'var(--dsw-radius-sm, 8px)', background: 'var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06))' } },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between' } },
        h(
          'strong',
          { style: { minWidth: 0, ...style.clamp } },
          `${t('sessions.detailTitle')} · ${typeof session.title === 'string' ? session.title : t('sessions.untitled')}`,
        ),
        h(C.Btn, { tone: 'ghost', onClick: props.onClose, title: t('sessions.collapse') }, t('common.close')),
      ),
      h(
        'div',
        { className: 'acc-tabs', role: 'tablist', 'aria-label': t('sessions.detailViewAria') },
        [
          { id: 'detail', label: t('sessions.viewDetail') },
          { id: 'activity', label: t('sessions.viewActivity') },
        ].map((entry) =>
          h(
            'button',
            {
              key: entry.id,
              type: 'button',
              role: 'tab',
              'aria-selected': view === entry.id,
              className: `acc-tab${view === entry.id ? ' is-active' : ''}`,
              onClick: () => setView(entry.id),
            },
            entry.label,
          ),
        ),
      ),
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
            shown.map((row) =>
              h(SessionRow, {
                key: row.id,
                row,
                t: props.t,
                selected: props.selected.has(row.id),
                expanded: props.expandedId === row.id,
                onToggle: props.onToggle,
                onExpand: props.onExpand,
              }),
            ),
            group.items.length > GROUP_RENDER_LIMIT
              ? h(
                  C.Btn,
                  { tone: 'ghost', onClick: () => setExpandedGroup((value) => !value) },
                  expandedGroup ? props.t('sessions.collapse') : props.t('sessions.showMoreRows', { shown: shown.length, total: group.items.length }),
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
    const [openGroups, setOpenGroups] = useState({})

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
      setOutcome(null)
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
        setOutcome(null)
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

    const remaining = Math.max(0, feed.total - items.length)
    const archiveUnavailable = (feed.meta && feed.meta.archive && feed.meta.archive.available === false)
      || (summary.status === 'ready' && summary.data && summary.data.archive && summary.data.archive.available === false)
    // The module never offers deletion, so the explanation must appear even
    // while the summary request is still loading or has failed.
    const deleteUnavailable = !(summary.status === 'ready' && summary.data && summary.data.delete && summary.data.delete.available === true)
    const searchMode = feed.status === 'ready' && feed.meta && feed.meta.search && feed.meta.search.mode === 'fulltext' ? t('sessions.searchModeFulltext') : t('sessions.searchModeTitleId')

    return h(
      'div',
      { style: style.section },
      h(
        C.Card,
        { title: t('sessions.listTitle') },
        /* Fixed row order: switching tab/view or typing never reflows this block. */
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between' } },
          h(
            'div',
            { className: 'acc-tabs', role: 'tablist', 'aria-label': t('sessions.tabAria') },
            [
              { id: 'all', label: t('sessions.tabAll') },
              { id: 'archived', label: t('sessions.tabArchived') },
            ].map((entry) =>
              h(
                'button',
                {
                  key: entry.id,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': tab === entry.id,
                  className: `acc-tab${tab === entry.id ? ' is-active' : ''}`,
                  onClick: () => setTab(entry.id),
                },
                entry.label,
              ),
            ),
          ),
          h(
            'div',
            { className: 'acc-tabs', role: 'group', 'aria-label': t('sessions.viewAria') },
            [
              { id: 'flat', label: t('sessions.viewFlat') },
              { id: 'workspace', label: t('sessions.viewWorkspace') },
            ].map((entry) =>
              h(
                'button',
                {
                  key: entry.id,
                  type: 'button',
                  'aria-pressed': view === entry.id,
                  className: `acc-tab${view === entry.id ? ' is-active' : ''}`,
                  onClick: () => setView(entry.id),
                },
                entry.label,
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'acc-row' },
          h('input', {
            type: 'search',
            className: 'acc-input acc-grow',
            value: input,
            placeholder: t('sessions.searchPlaceholder'),
            'aria-label': t('sessions.searchAria'),
            onChange: (event) => setInput(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Escape') setInput('') },
          }),
          input.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: () => setInput('') }, t('sessions.searchClear')) : null,
        ),
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between', minHeight: '20px' } },
          h(
            'span',
            { style: style.faint },
            feed.status === 'ready' ? `${t('sessions.loadedCount', { loaded: items.length, total: feed.total })} · ${searchMode}` : t('common.loading'),
          ),
          h('span', { style: style.muted }, t('sessions.selected', { count: selectedIds.length })),
        ),
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px' } },
          items.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: () => toggleAll(), disabled: items.length === 0 }, allSelected ? t('sessions.selectNone') : t('sessions.selectAll')) : null,
          selectedIds.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: () => setSelected(new Set()) }, t('sessions.clearSelection')) : null,
          h(C.Btn, {
            tone: 'primary',
            onClick: () => setConfirm({ mode: tab === 'archived' ? 'unarchive' : 'archive', ids: selectedIds }),
            disabled: busy || selectedIds.length === 0 || archiveUnavailable,
            title: archiveUnavailable ? t('sessions.archiveUnavailableShort') : t('sessions.batchActionHint', { count: selectedIds.length }),
          }, tab === 'archived' ? t('sessions.unarchiveAction') : t('sessions.archiveAction')),
          h(C.Btn, { tone: 'ghost', onClick: feed.refresh, disabled: feed.status === 'loading', icon: 'retry', ariaLabel: t('sessions.refreshList') }, t('common.refresh')),
        ),
        deleteUnavailable ? h(C.Notice, { tone: 'info' }, t('sessions.deleteNoticeShort')) : null,
        archiveUnavailable
          ? h(
              C.Notice,
              { tone: 'warn' },
              t('sessions.archiveUnavailableGeneric'),
              ACC.l10n.raw(t('sessions.rawHostText'), String((feed.meta && feed.meta.archive && feed.meta.archive.reason) || (summary.data && summary.data.archive && summary.data.archive.reason) || '')),
            )
          : null,
        h(AboutPanel, {
          t,
          items: [
            deleteUnavailable ? t('sessions.deleteNotice') : '',
            feed.meta && feed.meta.search && feed.meta.search.fulltext && feed.meta.search.fulltext.available === false
              ? t('sessions.searchFulltextDisabled')
              : '',
            feed.meta && feed.meta.search && feed.meta.search.titleIndex && feed.meta.search.titleIndex.complete === false && query.length > 0
              ? t('sessions.searchCoverage', { covered: feed.meta.search.titleIndex.covered, total: feed.meta.search.titleIndex.total })
              : '',
            currentSessionId.length === 0 ? t('sessions.currentHint') : '',
            t('sessions.sizeGenerationNote'),
          ].filter((text) => text.length > 0),
        }),
        h(BatchOutcome, {
          outcome,
          t,
          busy,
          onRetry: () => { if (outcome && outcome.result && Array.isArray(outcome.result.failedIds)) runBatch(outcome.mode, outcome.result.failedIds) },
          onDismiss: () => setOutcome(null),
        }),
      ),
      feed.status === 'loading'
        ? h(C.Loading, { label: t('sessions.loading'), list: true })
        : feed.status === 'error'
          ? h(C.ErrorBox, { error: feed.error, onRetry: feed.reload, label: t('sessions.loadFailed') })
          : items.length === 0
            ? (() => {
                const emptyTitle = query.length > 0 ? t('sessions.emptySearch', { query }) : tab === 'archived' ? t('sessions.emptyArchived') : t('sessions.emptyAll')
                const emptyHint = query.length > 0 ? t('sessions.emptySearchHint') : tab === 'archived' ? t('sessions.emptyArchivedHint') : t('sessions.emptyAllHint')
                return h(C.Empty, {
                  title: emptyTitle,
                  hint: emptyHint,
                  icon: 'inbox',
                  action: h(
                    'div',
                    { className: 'acc-row' },
                    h(C.Btn, { onClick: feed.reload, icon: 'retry' }, t('common.refresh')),
                    tab === 'archived' ? h(C.Btn, { tone: 'ghost', onClick: () => setTab('all') }, t('sessions.emptyBackToAll')) : null,
                    query.length > 0 ? h(C.Btn, { tone: 'ghost', onClick: () => setInput('') }, t('sessions.searchClear')) : null,
                  ),
                })
              })()
            : view === 'workspace'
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
                )
              : h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column' } },
                  items.map((row) =>
                    h(SessionRow, {
                      key: row.id,
                      row,
                      t,
                      selected: selected.has(row.id),
                      expanded: expandedId === row.id,
                      onToggle: toggleOne,
                      onExpand: toggleExpand,
                    }),
                  ),
                ),
      feed.status === 'ready' && items.length > 0
        ? feed.hasMore
          ? h(
              'div',
              { className: 'acc-row', style: { justifyContent: 'center' } },
              h(C.Btn, { onClick: feed.loadMore, disabled: feed.moreBusy }, feed.moreBusy ? t('sessions.loadingMore') : t('sessions.loadMore', { remaining })),
            )
          : h('div', { style: { ...style.faint, textAlign: 'center' } }, t('sessions.allLoaded', { total: feed.total }))
        : null,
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
    group: 'insight',
    render: (props) => h(SessionsPage, props),
  })
})()
