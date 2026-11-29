/* Instruction preview page (module J) — read-only view of what the model
 * received.
 *
 * Three views of the same instruction surface:
 *   files   — module A's chain discovery plus its rendered text: the
 *             approximation the host can rebuild without a session;
 *   session — the durable `agent-instructions` blocks of one session: the exact
 *             text the host injected;
 *   compare — byte and text comparison of the two sides, with the reason a
 *             difference is expected.
 *
 * Nothing here writes an instruction file, resumes a session or invents text:
 * every `{available:false}` payload renders its reason and hint, and a thrown
 * request renders the shared error state with a retry. The settings content
 * column already scrolls and pads its content, so this page owns vertical
 * rhythm only and never claims height/overflow. */
(function instructionPage() {
  /** Root rhythm: vertical only (the host owns padding and scrolling). */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '16px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 }
  const BUDGET_STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }
  const BUDGET_ROW_STYLE = { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 }
  const FACT_STYLE = { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }
  const FACT_LABEL_STYLE = { color: 'var(--dsw-alias-label-tertiary, #81858c)', font: '11px/16px var(--dsw-font-family, sans-serif)' }
  const FACT_VALUE_STYLE = { font: '600 18px/24px var(--dsw-font-family, sans-serif)', fontVariantNumeric: 'tabular-nums' }
  const MUTED_STYLE = { color: 'var(--dsw-alias-label-tertiary, #81858c)', font: '12px/18px var(--dsw-font-family, sans-serif)' }
  const BREAK_STYLE = { minWidth: 0, wordBreak: 'break-word' }
  const LIST_STYLE = { margin: 0, paddingInlineStart: '18px', color: 'var(--dsw-alias-label-secondary, #61666b)' }

  /** Above this many characters a block starts collapsed to keep cards dense. */
  const LONG_BLOCK_CHARS = 900
  /** The session picker lists the host's first page of sessions. */
  const SESSION_PAGE_SIZE = 50

  const VIEWS = [
    { id: 'files', labelKey: 'instruction.tabFiles' },
    { id: 'session', labelKey: 'instruction.tabSession' },
    { id: 'compare', labelKey: 'instruction.tabCompare' },
  ]

  /** @param {unknown} value @returns {string} */
  function textOf(value) {
    return value === null || value === undefined ? '' : String(value)
  }

  /** @param {unknown} value @returns {string} signed byte delta; positive means the session side is larger */
  function signedBytes(value, t) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return t('common.unknown')
    if (value === 0) return ACC.l10n.bytes(0, t)
    return `${value > 0 ? '+' : '-'}${ACC.l10n.bytes(Math.abs(value), t)}`
  }

  /** Localized label for a chain file's discovered source. @param {Function} t @param {unknown} source */
  function sourceLabel(t, source) {
    if (source === 'user-global') return t('instruction.sourceUserGlobal')
    if (source === 'project') return t('instruction.sourceProject')
    if (source === 'agents-home') return t('instruction.sourceAgentsHome')
    if (source === 'project-local') return t('instruction.sourceProjectLocal')
    return t('instruction.sourceUnknown')
  }

  /** @param {unknown} source */
  function sourceTone(source) {
    return source === 'user-global' || source === 'agents-home' ? 'info' : 'neutral'
  }

  /** Inline copy feedback (the host has no toast service). */
  function CopyButton(props) {
    const [state, setState] = ACC.useState('idle')
    const copy = ACC.useCallback(() => {
      const text = textOf(props.text)
      if (text.length === 0) {
        setState('failed')
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(() => setState('done'), () => setState('failed'))
        return
      }
      setState('failed')
    }, [props.text])
    ACC.useEffect(() => {
      if (state === 'idle') return undefined
      const timer = setTimeout(() => setState('idle'), 1800)
      return () => clearTimeout(timer)
    }, [state])
    const label = state === 'done' ? props.t('instruction.copied') : state === 'failed' ? props.t('instruction.copyFailed') : props.label
    return h(C.Btn, { tone: 'ghost', onClick: copy, title: label, ariaLabel: props.ariaLabel || label }, label)
  }

  /**
   * `{available:false}` body: reason and hint from the host, plus the original
   * text in the collapsible raw block when the English UI would show Chinese.
   * @param {{ data?: any, t: Function, onRetry?: Function }} props
   */
  function UnavailableBody(props) {
    const t = props.t
    const data = props.data !== null && typeof props.data === 'object' ? props.data : {}
    const reason = ACC.l10n.host('instruction.reasonGeneric', data.reason)
    const hint = ACC.l10n.host('instruction.hintGeneric', data.hint)
    const raw = [textOf(data.reason), textOf(data.hint)].filter((entry) => entry.length > 0).join('\n')
    return h(
      'div',
      { style: STACK_STYLE },
      reason.length > 0
        ? h('div', { className: 'acc-row' }, h('span', { style: MUTED_STYLE }, `${t('common.reason')}:`), h('span', { style: BREAK_STYLE }, reason))
        : null,
      hint.length > 0
        ? h('div', { className: 'acc-row' }, h('span', { style: MUTED_STYLE }, `${t('instruction.hint')}:`), h('span', { style: BREAK_STYLE }, hint))
        : null,
      raw.length > 0 ? ACC.l10n.raw(t('instruction.rawHostText'), raw) : null,
      props.onRetry ? h(C.Toolbar, null, h(C.Btn, { icon: 'retry', onClick: props.onRetry }, t('common.retry'))) : null,
    )
  }

  /** @param {{ data?: any, t: Function, title: string, onRetry?: Function }} props */
  function UnavailablePanel(props) {
    return h(C.Card, { title: props.title }, h(UnavailableBody, { data: props.data, t: props.t, onRetry: props.onRetry }))
  }

  /** Budget bar for one chain: renderedBytes / maxBytes plus the fits badge. */
  function BudgetBar(props) {
    const t = props.t
    const chain = props.chain !== null && typeof props.chain === 'object' ? props.chain : {}
    const renderedBytes = typeof chain.renderedBytes === 'number' && Number.isFinite(chain.renderedBytes) ? chain.renderedBytes : null
    const rawBytes = typeof chain.bytes === 'number' && Number.isFinite(chain.bytes) ? chain.bytes : null
    // Module A reports per-chain maxima in some deployments and one top-level
    // maximum in others; either source is authoritative, never a guessed value.
    const maxBytes = typeof chain.maxBytes === 'number' && Number.isFinite(chain.maxBytes) && chain.maxBytes > 0
      ? chain.maxBytes
      : typeof props.maxBytes === 'number' && Number.isFinite(props.maxBytes) && props.maxBytes > 0
        ? props.maxBytes
        : null
    const files = typeof chain.files === 'number' && Number.isFinite(chain.files) ? chain.files : null
    const fits = chain.fits === true
    const ratio = renderedBytes !== null && maxBytes !== null ? Math.max(0, Math.min(1, renderedBytes / maxBytes)) : null
    const usage = renderedBytes !== null && maxBytes !== null
      ? t('instruction.budgetUsage', { rendered: ACC.l10n.bytes(renderedBytes, t), max: ACC.l10n.bytes(maxBytes, t) })
      : t('common.unknown')
    return h(
      'div',
      { style: BUDGET_ROW_STYLE },
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'space-between' } },
        h('span', null, props.label),
        h('span', { className: 'acc-muted', style: { fontVariantNumeric: 'tabular-nums' } }, usage),
      ),
      ratio === null
        ? null
        : h(
            'div',
            { className: 'acc-bar', role: 'img', 'aria-label': `${props.label}: ${usage} · ${fits ? t('instruction.budgetFits') : t('instruction.budgetOver')}` },
            h('div', { className: `acc-bar-fill${fits ? '' : ' is-warn'}`, style: { width: `${Math.round(ratio * 100)}%` } }),
          ),
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px' } },
        h(C.Badge, { tone: fits ? 'success' : 'warn' }, fits ? t('instruction.budgetFits') : t('instruction.budgetOver')),
        rawBytes !== null ? h('span', { style: MUTED_STYLE }, t('instruction.budgetRaw', { bytes: ACC.l10n.bytes(rawBytes, t) })) : null,
        files !== null ? h('span', { style: MUTED_STYLE }, t('instruction.chainFilesCount', { count: ACC.fmt.num(files) })) : null,
      ),
    )
  }

  /** One badge per chain flag the host set on a file row. */
  function FileFlags(props) {
    const t = props.t
    const row = props.row !== null && typeof props.row === 'object' ? props.row : {}
    const badges = []
    if (row.inEffectiveChain === true) badges.push(h(C.Badge, { key: 'effective', tone: 'success' }, t('instruction.badgeEffective')))
    if (row.deduped === true) {
      badges.push(
        h(
          C.Badge,
          { key: 'deduped', tone: 'neutral', title: row.dedupedBy ? t('instruction.badgeDedupedBy', { path: textOf(row.dedupedBy) }) : undefined },
          t('instruction.badgeDeduped'),
        ),
      )
    }
    if (row.budgetOmitted === true) badges.push(h(C.Badge, { key: 'omitted', tone: 'warn' }, t('instruction.badgeOmitted')))
    if (row.budgetTruncated === true) badges.push(h(C.Badge, { key: 'truncated', tone: 'danger' }, t('instruction.badgeTruncated')))
    if (badges.length === 0) return h('span', { className: 'acc-cell-empty' }, t('common.none'))
    return h('div', { className: 'acc-row', style: { gap: '4px' } }, badges)
  }

  /** Chain rows: display path, source, bytes and the budget/dedup flags. */
  function ChainTable(props) {
    const t = props.t
    return h(C.Table, {
      columns: [
        {
          key: 'displayPath',
          label: t('instruction.displayPath'),
          render: (row) => h(C.Mono, { text: textOf(row.displayPath) || textOf(row.path) || '—', title: textOf(row.path) || undefined }),
        },
        { key: 'source', label: t('instruction.source'), render: (row) => h(C.Badge, { tone: sourceTone(row.source) }, sourceLabel(t, row.source)) },
        { key: 'bytes', label: t('common.bytes'), align: 'right', render: (row) => ACC.l10n.bytes(row.bytes, t) },
        { key: 'flags', label: t('instruction.flags'), render: (row) => h(FileFlags, { row, t }) },
      ],
      rows: Array.isArray(props.files) ? props.files : [],
      rowKey: 'path',
      empty: h(C.Empty, { title: t('instruction.chainEmpty'), hint: t('instruction.chainEmptyHint') }),
    })
  }

  /** Chain warnings are host free text: listed in Chinese, disclosed raw in English. */
  function ChainWarnings(props) {
    const t = props.t
    const warnings = props.warnings.map(textOf).filter((entry) => entry.length > 0)
    if (warnings.length === 0) return null
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(warnings.join(''))) {
      return ACC.l10n.raw(t('instruction.rawHostText'), warnings.join('\n'))
    }
    return h(
      'div',
      { style: STACK_STYLE },
      h('div', { className: 'acc-muted' }, t('instruction.chainWarnings')),
      h('ul', { style: LIST_STYLE }, warnings.map((warning, index) => h('li', { key: String(index) }, warning))),
    )
  }

  /** Files view, first card: discovery rows plus the budget bars. */
  function ChainCard(props) {
    const t = props.t
    const chain = props.chain
    const chains = chain.chains !== null && typeof chain.chains === 'object' ? chain.chains : {}
    const budget = chain.budget !== null && typeof chain.budget === 'object' ? chain.budget : {}
    const files = Array.isArray(chain.files) ? chain.files : []
    const warnings = Array.isArray(chain.warnings) ? chain.warnings : []
    const maxBytes = typeof budget.maxBytes === 'number' && Number.isFinite(budget.maxBytes) ? budget.maxBytes : null
    const budgetSource = textOf(budget.source)
    const cwd = textOf(chain.cwd)
    const projectRoot = textOf(chain.projectRoot)
    const cwdSource = textOf(chain.cwdSource)
    return h(
      C.Card,
      {
        title: t('instruction.chainTitle'),
        subtitle: t('instruction.chainFilesCount', { count: ACC.fmt.num(files.length) }),
        actions: h(
          'div',
          { className: 'acc-row' },
          h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: props.reload, title: t('common.refresh'), ariaLabel: t('common.refresh') }, t('common.refresh')),
        ),
      },
      h(
        'div',
        { style: BUDGET_STACK_STYLE },
        h(BudgetBar, { label: t('instruction.chainUserGlobal'), chain: chains.userGlobal, maxBytes, t }),
        h(BudgetBar, { label: t('instruction.chainProject'), chain: chains.project, maxBytes, t }),
      ),
      h(C.KeyValues, {
        items: [
          { label: t('instruction.chainCwd'), value: cwd.length > 0 ? h(C.Mono, { text: cwd }) : t('common.unknown') },
          { label: t('instruction.chainProjectRoot'), value: projectRoot.length > 0 ? h(C.Mono, { text: projectRoot }) : t('common.unknown') },
          { label: t('instruction.chainSource'), value: cwdSource.length > 0 ? cwdSource : t('common.unknown') },
          {
            label: t('instruction.budgetSource'),
            value: budgetSource.length > 0
              ? budgetSource
              : maxBytes !== null
                ? `${t('instruction.budgetUsage', { rendered: ACC.l10n.bytes(0, t), max: ACC.l10n.bytes(maxBytes, t) })}`
                : t('instruction.budgetSourceUnknown'),
          },
        ],
      }),
      h(ChainWarnings, { warnings, t }),
      chain.truncated === true ? h(C.Notice, { tone: 'warn' }, t('instruction.chainTruncated')) : null,
      h(ChainTable, { files, t }),
    )
  }

  /** Files view, second card: the rendered text (approximation) plus byte count. */
  function PreviewCard(props) {
    const t = props.t
    const preview = props.preview !== null && typeof props.preview === 'object' ? props.preview : null
    if (preview === null) return null
    if (preview.available !== true) {
      return h(C.Card, { title: t('instruction.previewTitle') }, h(UnavailableBody, { data: preview, t, onRetry: props.reload }))
    }
    const text = typeof preview.text === 'string' ? preview.text : ''
    const exact = preview.exact === true
    const bytes = typeof preview.bytes === 'number' && Number.isFinite(preview.bytes) ? preview.bytes : null
    const sections = Array.isArray(preview.sections) ? preview.sections : []
    const omitted = Array.isArray(preview.omitted) ? preview.omitted : []
    const truncated = Array.isArray(preview.truncated) ? preview.truncated : []
    const note = ACC.l10n.host('instruction.previewNote', preview.note)
    const actions = h(
      'div',
      { className: 'acc-row' },
      h(
        C.Badge,
        { tone: exact ? 'success' : 'warn', title: exact ? t('instruction.previewExact') : t('instruction.previewApprox') },
        exact ? t('instruction.exact') : t('instruction.approximate'),
      ),
      bytes !== null ? h('span', { className: 'acc-muted', style: { fontVariantNumeric: 'tabular-nums' } }, t('instruction.previewBytes', { bytes: ACC.l10n.bytes(bytes, t) })) : null,
      text.length > 0 ? h(CopyButton, { text, t, label: t('instruction.copyPreview') }) : null,
    )
    return h(
      C.Card,
      { title: t('instruction.previewTitle'), actions },
      h(
        'div',
        { style: STACK_STYLE },
        text.length > 0 ? h(C.Code, { text }) : h(C.Empty, { title: t('instruction.previewEmpty'), hint: t('instruction.previewEmptyHint') }),
        sections.length > 0 ? h('div', { style: { ...MUTED_STYLE, fontSize: '11px' } }, t('instruction.previewSections', { count: ACC.fmt.num(sections.length) })) : null,
        omitted.length > 0 ? h(C.Notice, { tone: 'warn' }, t('instruction.previewOmitted', { count: ACC.fmt.num(omitted.length) })) : null,
        truncated.length > 0 ? h(C.Notice, { tone: 'warn' }, t('instruction.previewTruncated', { count: ACC.fmt.num(truncated.length) })) : null,
        preview.responseTruncated === true ? h(C.Notice, { tone: 'warn' }, t('instruction.previewResponseTruncated')) : null,
        note.length > 0 ? h('div', { style: MUTED_STYLE }, note) : null,
        ACC.l10n.raw(t('instruction.rawHostText'), preview.note),
      ),
    )
  }

  /** Files view: discovery and rendering are independent requests. */
  function FilesView(props) {
    const t = props.t
    const state = ACC.useAsync(
      (context) => Promise.all([ACC.api('instruction.chain', {}, context), ACC.api('instruction.preview', {}, context)]),
      [],
    )
    if (state.status === 'loading') return h(C.Loading, { label: t('common.loading') })
    if (state.status === 'error') return h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('instruction.failed') })
    const pair = Array.isArray(state.data) ? state.data : []
    const chain = pair[0]
    const preview = pair[1]
    return h(
      'div',
      { style: STACK_STYLE },
      chain !== null && typeof chain === 'object' && chain.available === true
        ? h(ChainCard, { chain, t, reload: state.reload })
        : h(UnavailablePanel, { data: chain, t, title: t('instruction.chainUnavailableTitle'), onRetry: state.reload }),
      h(PreviewCard, { preview, t, reload: state.reload }),
    )
  }

  /** Host session rows; `items` is the documented field, `rows` a tolerated alias. */
  function sessionItems(feed) {
    if (feed === null || feed === undefined || feed.status !== 'ready') return []
    const data = feed.data
    if (data === null || typeof data !== 'object') return []
    const list = Array.isArray(data.items) ? data.items : Array.isArray(data.rows) ? data.rows : []
    return list.filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string' && row.id.length > 0)
  }

  /** Picker label: the title when the host has one, never a fabricated id title. */
  function sessionOptionLabel(row, t) {
    const title = typeof row.title === 'string' && row.title.length > 0 ? row.title : t('instruction.untitled')
    const at = typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) ? ACC.l10n.dateTime(row.updatedAt, t) : ''
    return at.length > 0 && at !== t('common.unknown') ? `${title} · ${at}` : title
  }

  /** Session picker shared by the session and compare views. */
  function SessionPickerCard(props) {
    const t = props.t
    const feed = props.feed
    const items = sessionItems(feed)
    const data = feed !== null && feed !== undefined && feed.status === 'ready' ? feed.data : null
    const unavailable = data !== null && typeof data === 'object' && data.available === false
    let body = null
    if (feed === undefined || feed === null) body = null
    else if (feed.status === 'loading') body = h(C.Loading, { label: t('common.loading') })
    else if (feed.status === 'error') body = h(C.ErrorBox, { error: feed.error, onRetry: feed.reload, label: t('instruction.sessionsFailed') })
    else if (unavailable) body = h(UnavailableBody, { data, t, onRetry: feed.reload })
    else if (items.length === 0) {
      body = h(C.Empty, {
        title: t('instruction.sessionsEmpty'),
        hint: t('instruction.sessionsEmptyHint'),
        action: h(C.Btn, { onClick: feed.reload }, t('common.refresh')),
      })
    } else {
      body = h(
        'div',
        { className: 'acc-row' },
        h(
          'select',
          {
            className: 'acc-select',
            value: props.value,
            'aria-label': t('instruction.sessionPickAria'),
            onChange: (event) => props.onChange(event.target.value),
          },
          h('option', { value: '' }, t('instruction.sessionPick')),
          items.map((row) => h('option', { key: row.id, value: row.id }, sessionOptionLabel(row, t))),
        ),
        h('span', { className: 'acc-muted', style: { fontVariantNumeric: 'tabular-nums' } }, t('instruction.sessionListLoaded', { count: ACC.fmt.num(items.length) })),
      )
    }
    return h(
      C.Card,
      {
        title: t('instruction.sessionPickTitle'),
        subtitle: t('instruction.sessionPickHint'),
        actions: feed === undefined || feed === null
          ? null
          : h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: feed.reload, title: t('instruction.sessionListRefresh'), ariaLabel: t('instruction.sessionListRefresh') }, t('common.refresh')),
      },
      body,
    )
  }

  /** One durable instruction block, collapsible when the text is long. */
  function InstructionBlock(props) {
    const t = props.t
    const item = props.item !== null && typeof props.item === 'object' ? props.item : {}
    const text = typeof item.text === 'string' ? item.text : ''
    const truncated = item.truncated === true
    const long = text.length > LONG_BLOCK_CHARS
    const [open, setOpen] = ACC.useState(!long)
    const seqText = typeof item.seq === 'number' ? ACC.fmt.num(item.seq) : textOf(item.seq)
    const bytesText = ACC.l10n.bytes(item.bytes, t)
    return h(
      C.Card,
      {
        title: t('instruction.blockTitle', { seq: seqText }),
        subtitle: `${t('instruction.blockTime')}: ${ACC.l10n.dateTime(item.at, t)} · ${bytesText}`,
        actions: h(
          'div',
          { className: 'acc-row' },
          h(C.Badge, { tone: item.baseline === true ? 'success' : 'neutral' }, item.baseline === true ? t('instruction.baseline') : t('instruction.change')),
          truncated ? h(C.Badge, { tone: 'warn' }, t('instruction.blockTruncated')) : null,
          text.length > 0 ? h(CopyButton, { text, t, label: t('instruction.copyBlock'), ariaLabel: t('instruction.copyBlockAria', { seq: seqText }) }) : null,
          long
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'acc-btn acc-btn-ghost',
                  'aria-expanded': open,
                  onClick: () => setOpen((value) => !value),
                },
                h('span', { 'aria-hidden': 'true' }, open ? '▾' : '▸'),
                open ? t('instruction.collapse') : t('instruction.expand'),
              )
            : null,
        ),
      },
      open
        ? h(
            'div',
            { style: STACK_STYLE },
            text.length > 0 ? h(C.Code, { text }) : h('div', { className: 'acc-muted' }, t('instruction.blockEmpty')),
            truncated ? h(C.Notice, { tone: 'warn' }, t('instruction.blockTruncatedHint')) : null,
          )
        : h('div', { className: 'acc-muted' }, t('instruction.blockCollapsed', { bytes: bytesText })),
    )
  }

  /** Session view: picker plus the exact instruction blocks of the picked session. */
  function SessionView(props) {
    const t = props.t
    const state = ACC.useAsync(
      (context) => (props.sessionId.length === 0 ? null : ACC.api('instruction.session', { sessionId: props.sessionId }, context)),
      [props.sessionId],
    )
    let content = null
    if (props.sessionId.length === 0) {
      content = h(C.Empty, { title: t('instruction.noSelection'), hint: t('instruction.noSelectionHint') })
    } else if (state.status === 'loading') {
      content = h(C.Loading, { label: t('common.loading') })
    } else if (state.status === 'error') {
      content = h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('instruction.sessionFailed') })
    } else {
      const data = state.data
      if (data === null || typeof data !== 'object') {
        content = h(C.Empty, { title: t('instruction.noSelection'), hint: t('instruction.noSelectionHint') })
      } else if (data.available !== true) {
        content = h(UnavailablePanel, { data, t, title: t('instruction.sessionUnavailableTitle'), onRetry: state.reload })
      } else {
        const items = Array.isArray(data.items) ? data.items : []
        const reason = ACC.l10n.host('instruction.sessionReason', data.reason)
        content = h(
          'div',
          { style: STACK_STYLE },
          h(
            'div',
            { className: 'acc-row', style: { justifyContent: 'space-between' } },
            h('span', { className: 'acc-muted' }, t('instruction.sessionInstructionCount', { count: ACC.fmt.num(items.length) })),
            h(
              'span',
              { className: 'acc-row', style: { gap: '4px' } },
              h('span', { style: MUTED_STYLE }, `${t('instruction.sessionId')}:`),
              h(C.Mono, { text: props.sessionId, title: props.sessionId, className: 'acc-muted' }),
            ),
          ),
          reason.length > 0 ? h('div', { style: MUTED_STYLE }, `${t('instruction.sessionReason')}: ${reason}`) : null,
          items.length === 0
            ? h(C.Empty, { title: t('instruction.sessionEmpty'), hint: t('instruction.sessionEmptyHint') })
            : h(
                'div',
                { style: STACK_STYLE },
                h('h3', { className: 'acc-section-title' }, t('instruction.sessionBlocksTitle')),
                items.map((item, index) => h(InstructionBlock, { key: `${textOf(item.seq)}-${index}`, item, t })),
              ),
        )
      }
    }
    return h(
      'div',
      { style: STACK_STYLE },
      h(SessionPickerCard, { feed: props.sessions, value: props.sessionId, onChange: props.onSelect, t }),
      content,
    )
  }

  /** One headline number in the comparison grid. */
  function CompareStat(props) {
    return h('div', { style: FACT_STYLE }, h('span', { style: FACT_LABEL_STYLE }, props.label), h('strong', { style: FACT_VALUE_STYLE }, props.value))
  }

  /** Comparison result: three byte counts, text/format badges and one explanation. */
  function CompareResult(props) {
    const t = props.t
    const data = props.data
    const same = data.sameText === true
    const exactFiles = data.exactFiles === true
    const sessionItems = typeof data.sessionItems === 'number' && Number.isFinite(data.sessionItems) ? data.sessionItems : null
    const note = ACC.l10n.host('instruction.compareNote', data.note)
    return h(
      C.Card,
      { title: t('instruction.compareTitle'), subtitle: t('instruction.compareSubtitle') },
      h(
        'div',
        { style: STACK_STYLE },
        h(
          'div',
          { className: 'acc-grid-fit' },
          h(CompareStat, { label: t('instruction.compareFilesBytes'), value: ACC.l10n.bytes(data.filesBytes, t) }),
          h(CompareStat, { label: t('instruction.compareSessionBytes'), value: ACC.l10n.bytes(data.sessionBytes, t) }),
          h(CompareStat, { label: t('instruction.compareDeltaBytes'), value: signedBytes(data.deltaBytes, t) }),
        ),
        h(
          'div',
          { className: 'acc-row' },
          h(C.Badge, { tone: same ? 'success' : 'warn' }, same ? t('instruction.sameText') : t('instruction.differentText')),
          h(C.Badge, { tone: exactFiles ? 'success' : 'warn' }, exactFiles ? t('instruction.exactFilesYes') : t('instruction.exactFilesNo')),
          sessionItems === null ? null : h(C.Badge, { tone: 'neutral' }, t('instruction.sessionItemsValue', { count: ACC.fmt.num(sessionItems) })),
        ),
        same ? null : h(C.Notice, { tone: 'warn' }, t('instruction.compareWhy')),
        note.length > 0 ? h('div', { style: MUTED_STYLE }, note) : null,
        ACC.l10n.raw(t('instruction.rawHostText'), data.note),
      ),
    )
  }

  /** Compare view: files approximation vs the session's exact baseline block. */
  function CompareView(props) {
    const t = props.t
    const state = ACC.useAsync(
      (context) => (props.sessionId.length === 0 ? null : ACC.api('instruction.compare', { sessionId: props.sessionId }, context)),
      [props.sessionId],
    )
    let content = null
    if (props.sessionId.length === 0) {
      content = h(C.Empty, { title: t('instruction.noSelection'), hint: t('instruction.noSelectionHint') })
    } else if (state.status === 'loading') {
      content = h(C.Loading, { label: t('common.loading') })
    } else if (state.status === 'error') {
      content = h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('instruction.compareFailed') })
    } else {
      const data = state.data
      if (data === null || typeof data !== 'object') {
        content = h(C.Empty, { title: t('instruction.noSelection'), hint: t('instruction.noSelectionHint') })
      } else if (data.available !== true) {
        content = h(UnavailablePanel, { data, t, title: t('instruction.compareUnavailableTitle'), onRetry: state.reload })
      } else {
        content = h(CompareResult, { data, t })
      }
    }
    return h(
      'div',
      { style: STACK_STYLE },
      h(SessionPickerCard, { feed: props.sessions, value: props.sessionId, onChange: props.onSelect, t }),
      content,
    )
  }

  /** @param {{ t: Function, navigate: Function }} props */
  function InstructionPage(props) {
    const t = props.t
    const summary = ACC.useAsync((context) => ACC.api('instruction.summary', {}, context), [])
    const sessions = ACC.useAsync((context) => ACC.api('sessions.list', { page: 1, limit: SESSION_PAGE_SIZE }, context), [])
    const [view, setView] = ACC.useState('files')
    const [sessionId, setSessionId] = ACC.useState('')

    // Picking the most recent session keeps the exact/compare views usable
    // without a second interaction; the user can change it at any time.
    ACC.useEffect(() => {
      if (sessionId.length > 0 || sessions.status !== 'ready') return
      const rows = sessionItems(sessions)
      if (rows.length > 0) setSessionId(String(rows[0].id))
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sessionId, sessions.status, sessions.data])

    const readOnly = h(C.Notice, { tone: 'info' }, t('instruction.readOnly'))
    let body = null
    if (summary.status === 'loading') {
      body = h(C.Loading, { label: t('common.loading') })
    } else if (summary.status === 'error') {
      body = h(C.ErrorBox, { error: summary.error, onRetry: summary.reload, label: t('instruction.failed') })
    } else if (summary.data === null || typeof summary.data !== 'object' || summary.data.available !== true) {
      body = h(UnavailablePanel, { data: summary.data, t, title: t('instruction.unavailableTitle'), onRetry: summary.reload })
    } else {
      const tabs = h(
        'div',
        { className: 'acc-tabs', role: 'tablist', 'aria-label': t('instruction.tabsLabel') },
        VIEWS.map((entry) =>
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
            t(entry.labelKey),
          ),
        ),
      )
      body = h(
        'div',
        { style: STACK_STYLE },
        summary.data.moduleA === false ? h(C.Notice, { tone: 'warn' }, t('instruction.moduleAUnavailable')) : null,
        h(C.Toolbar, null, tabs),
        view === 'files'
          ? h(FilesView, { t })
          : view === 'session'
            ? h(SessionView, { t, sessions, sessionId, onSelect: setSessionId })
            : h(CompareView, { t, sessions, sessionId, onSelect: setSessionId }),
      )
    }
    return h('div', { style: PAGE_STYLE }, readOnly, body)
  }

  ACC.registerPage({
    id: 'instruction',
    titleKey: 'nav.instruction',
    descriptionKey: 'nav.desc.instruction',
    icon: 'file-text',
    order: 40,
    group: 'edit',
    render: (props) => h(InstructionPage, props),
  })
})()
