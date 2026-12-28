/* AGENTS.md editor page — one toolbar (file picker, save, templates, backups,
 * unsaved state) over the editor, with a compact validation line under it.
 * Scope/budget facts, the effective chain list and the read-only effective
 * instruction preview live in a collapsed disclosure; the template center
 * (use + write-to-file + user-template CRUD) and backups open in host modals.
 *
 * The page owns no transport: every read/write goes through ACC.api, which is
 * the document-relative POST channel of this plugin. Colors use only the host's
 * shared `--acc-*` tokens (dark mode is covered by the host redefining the
 * underlying aliases; text always uses the readable `-text` variants). The
 * settings content column already scrolls and is narrow
 * (~360px), so the page never claims height/overflow. */

(function agentsPage() {
  /** Root rhythm: vertical only (the host owns padding and scrolling). */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }

  /** Host CSS-variable tokens defined by the shell; text colours stay on
   *  the shared readable `--acc-*-text` aliases so both themes pass contrast. */
  const V = {
    secondary: 'var(--acc-fg-weak)',
    faint: 'var(--acc-fg-faint)',
    border: 'var(--acc-border)',
    hover: 'var(--acc-hover)',
    accent: 'var(--acc-accent)',
    accentText: 'var(--acc-accent-text)',
    warn: 'var(--acc-warn-text)',
    success: 'var(--acc-success-text)',
    danger: 'var(--acc-danger-text)',
    radiusSm: 'var(--acc-radius-sm)',
    mono: 'var(--acc-mono)',
    font: 'var(--acc-font)',
  }

  const S = {
    editorColumn: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 },
    metaRow: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 11, color: V.secondary },
    issueRow: { display: 'flex', flexDirection: 'column', gap: 2, width: '100%', padding: '6px 8px', borderRadius: V.radiusSm, border: `0.5px solid ${V.border}`, background: 'transparent', boxSizing: 'border-box' },
    monoText: { fontFamily: V.mono, fontSize: 11, color: V.secondary },
    chainRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, minWidth: 0, padding: '2px 0', fontSize: 11 },
    clamp: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  }

  /** @param {(key: string, values?: Record<string, string | number>) => string} t @param {string} source */
  function sourceLabel(t, source) {
    if (source === 'user-global') return t('agents.sourceUserGlobal')
    if (source === 'agents-home') return t('agents.sourceAgentsHome')
    if (source === 'project-local') return t('agents.sourceProjectLocal')
    return t('agents.sourceProject')
  }

  /** Short reason shown after a disabled file option (and in its title). */
  function fileDisabledReason(item, t) {
    if (item === null || typeof item !== 'object') return ''
    if (item.available !== true) return t('agents.fileReasonUnavailable')
    if (item.editable === false) return t('agents.fileReasonReadonly')
    if (item.deduped === true) return t('agents.fileReasonDeduped')
    if (item.truncated === true || item.tooLarge === true) return t('agents.fileReasonTruncated')
    return ''
  }

  /** @param {(key: string, values?: Record<string, string | number>) => string} t @param {string} source */
  function cwdSourceLabel(t, source) {
    if (source === 'session') return t('agents.cwdSourceSession')
    if (source === 'working-directory-default') return t('agents.cwdSourceDefault')
    return t('agents.cwdSourceProcess')
  }

  /** @param {(key: string, values?: Record<string, string | number>) => string} t @param {number | null} maxBytes */
  function budgetText(t, maxBytes) {
    if (maxBytes === null || maxBytes === undefined) return t('agents.budgetUnknown')
    return `${ACC.fmt.num(maxBytes)} ${t('common.bytes')}`
  }

  /** @param {(key: string, values?: Record<string, string | number>) => string} t @param {string} source */
  function budgetSourceText(t, source) {
    if (source === 'config-editor') return t('agents.budgetSourceConfigEditor')
    if (source === 'profile-file') return t('agents.budgetSourceProfileFile')
    return t('agents.budgetSourceUnknown')
  }

  /** @param {string} code */
  function severityTone(code) {
    if (code === 'error') return 'danger'
    if (code === 'warn') return 'warn'
    return 'info'
  }

  /** @param {string} code @param {Function} t */
  function severityLabel(code, t) {
    if (code === 'error') return t('agents.severityError')
    if (code === 'warn') return t('agents.severityWarn')
    return t('agents.severityInfo')
  }

  /** Plain-language save failure copy; never interpolates host codes or text. */
  function saveErrorMessage(t, failure) {
    const code = failure && typeof failure.code === 'string' ? failure.code : ''
    if (code === 'network') return t('agents.saveFailedNetwork')
    if (code === 'forbidden') return t('agents.saveFailedForbidden')
    if (code === 'not_found') return t('agents.saveFailedNotFound')
    if (code === 'bad_request') return t('agents.saveFailedInvalid')
    return t('agents.saveFailed')
  }

  /** Locale pick from `{zh, en}` copy with fallback to the other language. */
  function localized(value, language) {
    if (typeof value === 'string' && value.length > 0) return value
    if (value === null || typeof value !== 'object') return ''
    const preferred = language === 'en' ? value.en : value.zh
    if (typeof preferred === 'string' && preferred.length > 0) return preferred
    const fallback = language === 'en' ? value.zh : value.en
    return typeof fallback === 'string' ? fallback : ''
  }

  /** Backend free text: verbatim in Chinese/ASCII; folded in English when it carries CJK. */
  function hostReason(t, text, labelKey) {
    const value = text === null || text === undefined ? '' : String(text)
    if (value.length === 0) return null
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(value)) return ACC.l10n.raw(t(labelKey || 'agents.rawHostText'), value)
    return h('div', { style: { wordBreak: 'break-word' } }, value)
  }

  /** Host free text for a tooltip/title; CJK falls back in the English UI. */
  function hostTitle(text, fallback) {
    const value = text === null || text === undefined ? '' : String(text)
    if (value.length === 0) return ''
    if (ACC.l10n.lang() === 'en' && ACC.l10n.hasCjk(value)) return fallback
    return value
  }

  /** Inline copy feedback; no toast service is available, so the label changes. */
  function CopyButton(props) {
    const [state, setState] = ACC.useState('idle')
    const keys = props.keys || { idle: 'agents.copy', done: 'agents.copied', failed: 'agents.copyFailed' }
    const copy = ACC.useCallback(() => {
      const text = String(props.text === null || props.text === undefined ? '' : props.text)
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
    const label = state === 'done' ? props.t(keys.done) : state === 'failed' ? props.t(keys.failed) : (props.label || props.t(keys.idle))
    return h(
      C.Btn,
      { tone: 'ghost', onClick: copy, title: props.title || label, ariaLabel: props.ariaLabel || props.title || label },
      h('span', { 'aria-live': 'polite' }, label),
    )
  }

  /** Download helper; returns false when the environment cannot create blob URLs. */
  function useDownload() {
    const timers = ACC.useRef([])
    const urls = ACC.useRef(new Set())
    ACC.useEffect(() => () => {
      for (const timer of timers.current) clearTimeout(timer)
      timers.current = []
      for (const url of urls.current) {
        try {
          URL.revokeObjectURL(url)
        } catch (error) {
          void error
        }
      }
      urls.current.clear()
    }, [])
    return ACC.useCallback((input) => {
      let url = null
      const release = () => {
        if (url === null) return
        const target = url
        url = null
        urls.current.delete(target)
        try {
          URL.revokeObjectURL(target)
        } catch (error) {
          void error
        }
      }
      try {
        if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false
        const blob = new Blob([String(input.text || '')], { type: input.mime })
        url = URL.createObjectURL(blob)
        urls.current.add(url)
        const anchor = document.createElement('a')
        if (anchor === null || anchor === undefined || typeof anchor.click !== 'function') {
          release()
          return false
        }
        anchor.href = url
        anchor.download = String(input.filename || 'download.json')
        anchor.click()
        const timer = setTimeout(() => {
          timers.current = timers.current.filter((entry) => entry !== timer)
          release()
        }, 1000)
        timers.current.push(timer)
        return true
      } catch (error) {
        void error
        release()
        return false
      }
    }, [])
  }

  /** @param {any} item @param {Function} t */
  function chainItemBadges(item, t) {
    const badges = []
    if (item === null || typeof item !== 'object') return badges
    if (item.available !== true) {
      badges.push(h(C.Badge, { key: 'unavailable', tone: 'warn', title: hostTitle(item.reason, t('agents.chainUnavailable')) }, t('agents.chainUnavailable')))
      return badges
    }
    if (item.deduped === true) {
      badges.push(h(C.Badge, { key: 'deduped', tone: 'neutral', title: typeof item.dedupedBy === 'string' && item.dedupedBy.length > 0 ? t('agents.dedupedBy', { path: item.dedupedBy }) : undefined }, t('agents.chainDeduped')))
    }
    if (item.budgetOmitted === true) badges.push(h(C.Badge, { key: 'omitted', tone: 'warn' }, t('agents.chainOmitted')))
    if (item.budgetTruncated === true || item.truncated === true) badges.push(h(C.Badge, { key: 'truncated', tone: 'warn' }, t('agents.chainTruncated')))
    if (item.inEffectiveChain === true) badges.push(h(C.Badge, { key: 'effective', tone: 'success' }, t('agents.chainEffective')))
    if (badges.length === 0 && item.inEffectiveChain === false) badges.push(h(C.Badge, { key: 'inactive', tone: 'neutral' }, t('agents.chainInactive')))
    return badges
  }

  /** @param {{ items: any[], t: Function }} props */
  function ChainFileList(props) {
    const { items, t } = props
    const rows = Array.isArray(items) ? items : []
    if (rows.length === 0) {
      return h('div', { style: { fontSize: 11, color: V.secondary } }, t('agents.chainFilesEmpty'))
    }
    const maxRows = 50
    const visible = rows.slice(0, maxRows)
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
      h('div', { className: 'acc-section-title' }, t('agents.chainFilesTitle')),
      h(
        'div',
        { role: 'list', style: { display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 180, overflowY: 'auto', border: `0.5px solid ${V.border}`, borderRadius: V.radiusSm, padding: '4px 8px', minWidth: 0 } },
        visible.map((item, index) =>
          h(
            'div',
            { key: typeof item.path === 'string' && item.path.length > 0 ? item.path : `chain-${index}`, role: 'listitem', style: { ...S.chainRow } },
            h('span', { className: 'acc-mono', style: { flex: '1 1 120px', minWidth: 0, fontSize: 11 }, title: String(item.displayPath || item.path || '') }, String(item.displayPath || item.path || '')),
            h('span', { style: { flex: 'none', fontSize: 11, color: V.secondary } }, sourceLabel(t, item.source)),
            typeof item.bytes === 'number' && Number.isFinite(item.bytes) ? h('span', { style: { flex: 'none', fontSize: 11, color: V.secondary } }, ACC.fmt.bytes(item.bytes)) : null,
            h('span', { style: { display: 'inline-flex', gap: 4, flexWrap: 'wrap', flex: 'none' } }, chainItemBadges(item, t)),
          ),
        ),
      ),
      rows.length > visible.length ? h('div', { style: { fontSize: 11, color: V.secondary } }, t('agents.chainMore', { count: rows.length - visible.length })) : null,
    )
  }

  /** @param {{ label: string, bytes?: any, maxBytes?: any, fits?: any, t: Function }} props */
  function BudgetMeter(props) {
    const { label, bytes, maxBytes, fits, t } = props
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null
    if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes <= 0) return null
    const ratio = bytes / maxBytes
    const percent = Math.max(0, Math.min(100, Math.round(ratio * 100)))
    const tone = fits === false || ratio > 1 ? ' is-danger' : ratio >= 0.85 ? ' is-warn' : ''
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 } },
      h(
        'div',
        { className: 'acc-row', style: { gap: 6, fontSize: 11, color: V.secondary } },
        h('span', null, label),
        h('span', { className: 'acc-grow' }),
        h('span', { className: 'acc-mono', style: { fontSize: 11 } }, t('agents.budgetUsage', { bytes: ACC.fmt.bytes(bytes), max: ACC.fmt.bytes(maxBytes), percent: String(percent) })),
      ),
      h(
        'div',
        { className: 'acc-bar', role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': maxBytes, 'aria-valuenow': Math.min(bytes, maxBytes) },
        h('div', { className: `acc-bar-fill${tone}`, style: { width: `${percent}%` } }),
      ),
    )
  }

  /** @param {{ t: Function, state: any, onRetry: Function, onClose: Function }} props */
  function InstructionPreviewModal(props) {
    const { t } = props
    const preview = props.state !== null && typeof props.state === 'object' ? props.state : { status: 'loading' }
    const data = preview.status === 'ready' && preview.data !== null && typeof preview.data === 'object' ? preview.data : null
    let body
    let canCopy = false
    if (preview.status === 'error') {
      body = h(C.ErrorBox, { error: preview.error, onRetry: props.onRetry, label: t('agents.previewFailed') })
    } else if (data === null) {
      body = h(C.Loading, { label: t('agents.previewLoading') })
    } else if (data.available !== true) {
      body = h(
        C.Notice,
        { tone: 'warn' },
        h('div', null, t('agents.previewUnavailable')),
        hostReason(t, data.reason),
        hostReason(t, data.hint),
      )
    } else {
      const text = typeof data.text === 'string' ? data.text : ''
      canCopy = text.length > 0
      const exact = data.exact === true
      const sections = Array.isArray(data.sections) ? data.sections : null
      const omitted = Array.isArray(data.omitted) ? data.omitted : null
      const truncated = Array.isArray(data.truncated) ? data.truncated : null
      const truncatedNames = truncated === null
        ? null
        : truncated.map((entry) => (entry !== null && typeof entry === 'object' ? String(entry.displayPath || '') : String(entry === null || entry === undefined ? '' : entry))).filter((name) => name.length > 0)
      body = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
        h(
          'div',
          { className: 'acc-row', style: { gap: 6 } },
          h(C.Badge, { tone: exact ? 'success' : 'warn' }, exact ? t('agents.previewExact') : t('agents.previewApprox')),
          h(C.Badge, { tone: 'neutral' }, typeof data.bytes === 'number' && Number.isFinite(data.bytes) ? ACC.fmt.bytes(data.bytes) : t('common.unknown')),
          sections !== null ? h(C.Badge, { tone: 'neutral' }, `${t('agents.previewSections')} ${sections.length}`) : null,
          omitted !== null ? h(C.Badge, { tone: omitted.length > 0 ? 'warn' : 'neutral' }, `${t('agents.previewOmitted')} ${omitted.length}`) : null,
          truncatedNames !== null ? h(C.Badge, { tone: truncatedNames.length > 0 ? 'warn' : 'neutral' }, `${t('agents.previewTruncated')} ${truncatedNames.length}`) : null,
        ),
        data.exact !== true ? h(C.Notice, { tone: 'warn' }, t('agents.previewApproxNote')) : null,
        data.responseTruncated === true ? h(C.Notice, { tone: 'warn' }, t('agents.previewResponseTruncated')) : null,
        h(C.KeyValues, {
          items: [
            { label: t('agents.previewBytes'), value: typeof data.bytes === 'number' && Number.isFinite(data.bytes) ? ACC.fmt.bytes(data.bytes) : '—' },
            { label: t('agents.previewSections'), value: sections === null ? '—' : String(sections.length) },
            { label: t('agents.previewOmitted'), value: omitted === null ? '—' : omitted.length === 0 ? '0' : omitted.map((entry) => String(entry)).join(', ') },
            { label: t('agents.previewTruncated'), value: truncatedNames === null ? '—' : truncatedNames.length === 0 ? '0' : truncatedNames.join(', ') },
          ],
        }),
        h(C.Code, { text }),
      )
    }
    return h(
      C.Modal,
      {
        title: t('agents.previewInstructionTitle'),
        onClose: props.onClose,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          canCopy ? h(CopyButton, { t, text: data && typeof data.text === 'string' ? data.text : '', label: t('agents.copyPreview'), keys: { idle: 'agents.copy', done: 'agents.copied', failed: 'agents.copyFailed' } }) : null,
          h(C.Btn, { onClick: props.onClose }, t('common.close')),
        ),
      },
      body,
    )
  }

  /**
   * Collapsible scope, budget, effective-chain list and the read-only effective
   * instruction preview, closed by default.
   * @param {{ chain: any, t: Function, hasDoc: boolean }} props
   */
  function ScopeTrendDisclosure(props) {
    const { t } = props
    const [open, setOpen] = ACC.useState(false)
    return h(
      C.Disclosure,
      {
        open,
        label: t('more.instruction.trendTitle'),
        hint: t('more.instruction.trendHint'),
        onToggle: () => setOpen(!open),
      },
      open ? h(ACC.morePanels.TrendBody, { t }) : null,
    )
  }

  function ScopeDisclosure(props) {
    const { chain, t } = props
    const [open, setOpen] = ACC.useState(false)
    const [previewOpen, setPreviewOpen] = ACC.useState(false)
    const [previewState, setPreviewState] = ACC.useState({ status: 'idle' })
    const previewSeqRef = ACC.useRef(0)
    async function loadPreview() {
      const seq = previewSeqRef.current + 1
      previewSeqRef.current = seq
      setPreviewState({ status: 'loading' })
      try {
        const result = await ACC.api('instruction.preview', {}, {})
        if (seq !== previewSeqRef.current) return
        setPreviewState({ status: 'ready', data: result !== null && typeof result === 'object' ? result : {} })
      } catch (error) {
        if (seq !== previewSeqRef.current) return
        setPreviewState({ status: 'error', error })
      }
    }
    const budget = chain.budget || {}
    const chains = chain.chains || {}
    const userGlobal = chains.userGlobal || {}
    const project = chains.project || {}
    const items = Array.isArray(chain.items) ? chain.items : []
    const warnings = Array.isArray(chain.warnings) ? chain.warnings : []
    const maxBytes = typeof budget.maxBytes === 'number' && Number.isFinite(budget.maxBytes) && budget.maxBytes > 0 ? budget.maxBytes : null
    const omittedCount = items.filter((item) => item !== null && typeof item === 'object' && item.budgetOmitted === true).length
    const truncatedCount = items.filter((item) => item !== null && typeof item === 'object' && (item.budgetTruncated === true || item.truncated === true)).length
    const chainOver = userGlobal.fits === false || project.fits === false || omittedCount > 0 || truncatedCount > 0
      || (maxBytes !== null && ((typeof userGlobal.bytes === 'number' && userGlobal.bytes > maxBytes) || (typeof project.bytes === 'number' && project.bytes > maxBytes)))
    return h(
      C.Disclosure,
      { open, label: t('agents.scopeTitle'), hint: t('agents.scopeHint'), onToggle: () => setOpen(!open) },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        h(C.KeyValues, {
          items: [
            { label: t('agents.cwd'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(chain.cwd || '')) },
            { label: t('agents.cwdSource'), value: cwdSourceLabel(t, chain.cwdSource) },
            { label: t('agents.projectRoot'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(chain.projectRoot || '')) },
            { label: t('agents.budget'), value: `${budgetText(t, budget.maxBytes)} · ${budgetSourceText(t, budget.source)}` },
            {
              label: t('agents.chainBytes'),
              value: `${ACC.fmt.bytes(userGlobal.bytes === undefined ? NaN : userGlobal.bytes)} + ${ACC.fmt.bytes(project.bytes === undefined ? NaN : project.bytes)}`,
            },
          ],
        }),
        maxBytes !== null || (typeof userGlobal.maxBytes === 'number' && userGlobal.maxBytes > 0) || (typeof project.maxBytes === 'number' && project.maxBytes > 0)
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
              h(BudgetMeter, { label: t('agents.budgetChainUserGlobal'), bytes: userGlobal.bytes, maxBytes: typeof userGlobal.maxBytes === 'number' && userGlobal.maxBytes > 0 ? userGlobal.maxBytes : maxBytes, fits: userGlobal.fits, t }),
              h(BudgetMeter, { label: t('agents.budgetChainProject'), bytes: project.bytes, maxBytes: typeof project.maxBytes === 'number' && project.maxBytes > 0 ? project.maxBytes : maxBytes, fits: project.fits, t }),
            )
          : null,
        chainOver
          ? h(C.Notice, { tone: 'warn' }, omittedCount > 0 || truncatedCount > 0 ? t('agents.overBudgetSummary', { omitted: omittedCount, truncated: truncatedCount }) : t('agents.overBudgetSimple'))
          : null,
        h(ChainFileList, { items, t }),
        warnings.length > 0
          ? h(C.Notice, { tone: 'warn' }, h('div', null, t('agents.warningsFallback')), hostReason(t, warnings.join('\n')))
          : null,
        open && ACC.morePanels && typeof ACC.morePanels.InstructionSessionCard === 'function'
          ? h(ACC.morePanels.InstructionSessionCard, { t })
          : null,
        open && ACC.morePanels && typeof ACC.morePanels.TrendBody === 'function'
          ? h(ScopeTrendDisclosure, { t })
          : null,
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(
            C.Btn,
            {
              onClick: () => {
                setPreviewOpen(true)
                loadPreview()
              },
              disabled: props.hasDoc !== true,
              title: t('agents.previewInstruction'),
            },
            t('agents.previewInstruction'),
          ),
        ),
      ),
      previewOpen && props.hasDoc === true
        ? h(InstructionPreviewModal, { t, state: previewState, onRetry: loadPreview, onClose: () => setPreviewOpen(false) })
        : null,
    )
  }

  /**
   * Toolbar row: file picker, save, templates, backups and the unsaved marker.
   * @param {{ t: Function, items: any[], selectedPath: string, dirty: boolean, busy: string,
   *   onSelectFile: Function, onSave: Function, onOpenTemplates: Function, onOpenBackups: Function }} props
   */
  function EditorToolbar(props) {
    const { t } = props
    const readable = props.items.filter((item) => item.available === true && item.deduped !== true && item.editable !== false)
    const selected = readable.some((item) => item.path === props.selectedPath)
      ? props.selectedPath
      : (readable.length > 0 ? readable[0].path : '')
    return h(
      'div',
      { className: 'acc-toolbar' },
      h(
        'select',
        {
          className: 'acc-select',
          'aria-label': t('agents.fileSelectLabel'),
          value: selected,
          disabled: props.busy !== '',
          onChange: (event) => props.onSelectFile(event.target.value),
          style: { flex: '1 1 180px', minWidth: 0, maxWidth: 300, padding: '2px 8px', fontSize: 12 },
        },
        props.items.map((item) => {
          const reason = fileDisabledReason(item, props.t)
          const display = String(item.displayPath || item.path || '')
          return h(
            'option',
            {
              key: item.path,
              value: item.path,
              disabled: item.available !== true || item.deduped === true || item.editable === false,
              title: reason.length > 0 ? reason : display,
            },
            reason.length > 0 ? `${display} (${reason})` : display,
          )
        }),
      ),
      h(
        C.Btn,
        { tone: 'primary', onClick: props.onSave, disabled: props.busy !== '' || !props.dirty, icon: 'check' },
        props.busy === 'save' ? t('agents.saving') : t('agents.save'),
      ),
      h(C.Btn, { onClick: props.onOpenTemplates, disabled: props.busy !== '' }, t('agents.templates')),
      h(C.Btn, { onClick: props.onOpenBackups, disabled: props.busy === 'save' || props.busy === 'restore' }, t('agents.backups')),
      h(
        'span',
        { style: { marginLeft: 'auto', fontSize: 12, color: props.dirty ? V.warn : V.secondary }, role: 'status' },
        props.dirty ? t('agents.dirty') : t('agents.clean'),
      ),
    )
  }

  /**
   * @param {{ doc: any, t: Function, dirty: boolean, busy: string, conflict: boolean,
   *   notice: string | null, error: string | null, onSave: Function, onForce: Function,
   *   onReloadDisk: Function, onViewDiff: Function, onClearConflict: Function,
   *   editorRef: any, onEditorChange: Function, onTabKey: Function }} props
   */
  function EditorPane(props) {
    const doc = props.doc
    const { t } = props
    return h(
      'div',
      { style: S.editorColumn },
      props.conflict
        ? h(
            C.Notice,
            { tone: 'danger' },
            h('div', { style: { fontWeight: 500 } }, t('agents.conflictTitle')),
            h('div', null, t('agents.conflictHint')),
            h('div', { className: 'acc-notice acc-notice-info' }, t('agents.conflictReloadHint')),
            h(
              'div',
              { className: 'acc-row', style: { gap: 6, marginTop: 2 } },
              h(C.Btn, { tone: 'primary', onClick: props.onReloadDisk }, t('agents.conflictReloadPrimary')),
              h(C.Btn, { onClick: props.onViewDiff }, t('agents.viewDiff')),
              h(C.Btn, { tone: 'danger', onClick: props.onForce }, t('agents.conflictForcePrimary')),
              h(C.Btn, { tone: 'ghost', onClick: props.onClearConflict }, t('common.cancel')),
            ),
          )
        : null,
      props.error !== null ? h(C.Notice, { tone: 'danger' }, props.error) : null,
      props.notice !== null ? h(C.Notice, { tone: 'success' }, props.notice) : null,
      h('textarea', {
        key: doc.path,
        ref: props.editorRef,
        defaultValue: doc.text,
        readOnly: props.busy === 'save' || props.busy === 'restore',
        onChange: props.onEditorChange,
        onKeyDown: props.onTabKey,
        spellCheck: false,
        wrap: 'off',
        'aria-label': t('agents.editor'),
        'aria-describedby': 'acc-agents-tab-hint',
        className: 'acc-textarea',
        style: { minHeight: 320 },
      }),
      h('div', { id: 'acc-agents-tab-hint', style: S.monoText }, t('agents.tabHint')),
    )
  }

  /**
   * One validation finding: severity, line jump, plain reason/fix and the
   * ignore/unignore action. The internal rule id stays out of the UI.
   * @param {{ issue: any, t: Function, busy: boolean, onGoto: Function, onToggleIgnore: Function }} props
   */
  function IssueRow(props) {
    const { issue, t } = props
    const severity = issue.severity === 'error' ? 'error' : issue.severity === 'warn' ? 'warn' : 'info'
    const ruleKey = typeof issue.rule === 'string' && issue.rule.length > 0 ? issue.rule : 'generic'
    const reason = ACC.l10n.host(`agents.rule.${ruleKey}.reason`, issue.reason) || t('agents.rule.generic.reason')
    const fix = ACC.l10n.host(`agents.rule.${ruleKey}.fix`, issue.fix)
    const ignored = issue.ignored === true
    const line = typeof issue.line === 'number' ? issue.line : 1
    const lineEnd = typeof issue.lineEnd === 'number' && issue.lineEnd !== line ? `–${issue.lineEnd}` : ''
    return h(
      'div',
      { style: S.issueRow },
      h(
        'div',
        { className: 'acc-row', style: { gap: 6 } },
        h(C.Badge, { tone: severityTone(severity) }, severityLabel(severity, t)),
        ignored ? h(C.Badge, { tone: 'neutral' }, t('agents.ignoredBadge')) : null,
        h(
          'button',
          {
            type: 'button',
            className: 'acc-btn acc-btn-ghost',
            onClick: () => props.onGoto(line),
            title: t('agents.gotoLine', { line }),
            'aria-label': t('agents.gotoLine', { line }),
            style: { padding: '0 6px', fontFamily: V.mono, fontSize: 11 },
          },
          `↦ ${t('agents.line')} ${line}${lineEnd}`,
        ),
        h('span', { className: 'acc-grow' }),
        h(
          C.Btn,
          {
            tone: 'ghost',
            disabled: props.busy,
            onClick: () => props.onToggleIgnore(issue),
            ariaLabel: ignored ? t('agents.unignore') : t('agents.ignore'),
          },
          ignored ? t('agents.unignore') : t('agents.ignore'),
        ),
      ),
      h('div', { style: { fontSize: 12, wordBreak: 'break-word' } }, reason),
      fix ? h('div', { style: S.monoText }, `${t('agents.fix')}: ${fix}`) : null,
    )
  }

  /**
   * Validation status line under the editor: passing, or the count of failing
   * checks with their rows; info findings stay behind "all checks".
   * @param {{ report: any, t: Function, bytes?: number, busy: boolean, onGoto: Function, onToggleIgnore: Function }} props
   */
  function ValidationStatus(props) {
    const { report, t } = props
    const [openAll, setOpenAll] = ACC.useState(false)
    const items = Array.isArray(report.items) ? report.items : []
    const active = items.filter((issue) => issue.ignored !== true)
    const errors = active.filter((issue) => issue.severity === 'error')
    const warnings = active.filter((issue) => issue.severity === 'warn')
    const infos = active.filter((issue) => issue.severity !== 'error' && issue.severity !== 'warn')
    const ignored = items.filter((issue) => issue.ignored === true)
    const failing = [...errors, ...warnings]
    const ordered = [...errors, ...warnings, ...infos, ...ignored]
    const failedCount = failing.length
    const counts = report.counts !== null && typeof report.counts === 'object' ? report.counts : {}
    const countsTotal = ['error', 'warn', 'info', 'ignored'].reduce((sum, key) => sum + (typeof counts[key] === 'number' && Number.isFinite(counts[key]) ? counts[key] : 0), 0)
    const checkedCount = typeof report.total === 'number' && Number.isFinite(report.total)
      ? report.total
      : items.length > 0
        ? items.length
        : countsTotal
    const bytesText = typeof props.bytes === 'number' && Number.isFinite(props.bytes) && props.bytes >= 0 ? ACC.fmt.bytes(props.bytes) : null
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      h(
        'div',
        { className: 'acc-row', style: { gap: 8 } },
        failedCount === 0
          ? h(C.Badge, { tone: 'success' }, t('agents.checkPassed'))
          : h(C.Badge, { tone: errors.length > 0 ? 'danger' : 'warn' }, t('agents.checkFailedCount', { count: failedCount })),
        h(
          'span',
          { style: { fontSize: 11, color: V.secondary } },
          bytesText !== null ? t('agents.checkedSummary', { count: checkedCount, bytes: bytesText }) : t('agents.checkedCount', { count: checkedCount }),
        ),
        ignored.length > 0 ? h('span', { style: { fontSize: 11, color: V.secondary } }, `${t('agents.ignoredBadge')} ${ignored.length}`) : null,
      ),
      failing.length > 0
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
            failing.map((issue, index) =>
              h(IssueRow, {
                key: issue.fingerprint || `${issue.file || ''}:${issue.line || 0}:${issue.rule || index}`,
                issue,
                t,
                busy: props.busy,
                onGoto: props.onGoto,
                onToggleIgnore: props.onToggleIgnore,
              }),
            ),
          )
        : null,
      infos.length > 0 || ignored.length > 0
        ? h(
            C.Disclosure,
            {
              open: openAll,
              label: t('agents.allChecks'),
              hint: t('agents.allChecksCount', { count: items.length }),
              onToggle: () => setOpenAll(!openAll),
            },
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              ordered.map((issue, index) =>
                h(IssueRow, {
                  key: issue.fingerprint || `${issue.file || ''}:${issue.line || 0}:${issue.rule || index}`,
                  issue,
                  t,
                  busy: props.busy,
                  onGoto: props.onGoto,
                  onToggleIgnore: props.onToggleIgnore,
                }),
              ),
            ),
          )
        : null,
    )
  }

  /**
   * Host diff headers carry Chinese labels; they are the only non-content lines
   * of a diff, so map just those two header lines in the English UI.
   * @param {unknown} text @param {Function} t @returns {string}
   */
  function localizeDiff(text, t) {
    const source = String(text === null || text === undefined ? '' : text)
    if (ACC.l10n.lang() !== 'en') return source
    return source
      .split('\n')
      .map((line) => {
        if (/^---\s*磁盘当前内容/.test(line)) return line.replace('磁盘当前内容', t('agents.diffFrom'))
        if (/^\+\+\+\s*编辑器内容/.test(line)) return line.replace('编辑器内容', t('agents.diffTo'))
        const backupHeader = /^---\s*备份\s+(.+)$/.exec(line)
        if (backupHeader !== null) return `--- ${t('agents.diffFromBackup', { name: backupHeader[1] })}`
        if (/^\+\+\+\s*磁盘当前内容/.test(line)) return `+++ ${t('agents.diffFrom')}`
        if (line === '(无差异)') return t('agents.diffEmpty')
        const eol = /^\\ 末尾换行不同：before=(有|无) after=(有|无)$/.exec(line)
        if (eol !== null) {
          const yesNo = (value) => (value === '有' ? t('agents.yes') : t('agents.no'))
          return `\\ ${t('agents.diffEolLine', { before: yesNo(eol[1]), after: yesNo(eol[2]) })}`
        }
        return line
      })
      .join('\n')
  }

  /** Line-level diff block shared by the diff dialogs and the save confirmation. */
  function DiffView(props) {
    const { t } = props
    const lines = localizeDiff(props.text, props.t).split('\n')
    const empty = lines.length === 0 || (lines.length === 1 && lines[0].length === 0)
    const clipped = lines.length > 600
    const shown = clipped ? lines.slice(0, 600) : lines
    const truncated = props.truncated === true
    const notices = []
    if (clipped) {
      notices.push(h(C.Notice, { key: 'clip', tone: 'warn' }, t('agents.diffClipped', { shown: 600, total: lines.length })))
    } else if (truncated) {
      notices.push(h(C.Notice, { key: 'trunc', tone: 'warn' }, lines.length === 0 ? t('agents.diffTruncatedEmpty') : t('agents.diffTruncated', { shown: lines.length })))
    }
    if (props.exact === false && !truncated) {
      notices.push(h(C.Notice, { key: 'approx', tone: 'info' }, t('agents.diffApprox')))
    }
    if (empty) {
      if (notices.length > 0) return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } }, notices)
      return h(C.Notice, { tone: 'info' }, t('agents.diffEmpty'))
    }
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
      notices,
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', border: `0.5px solid ${V.border}`, borderRadius: V.radiusSm, overflow: 'hidden' } },
        shown.map((line, index) => {
          const kind = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'context'
          const background = kind === 'add' ? 'color-mix(in srgb, var(--acc-success) 14%, transparent)'
            : kind === 'del' ? 'color-mix(in srgb, var(--acc-danger) 14%, transparent)'
              : kind === 'hunk' ? V.hover : 'transparent'
          const color = kind === 'add' ? V.success : kind === 'del' ? V.danger : 'inherit'
          return h(
            'div',
            { key: String(index), style: { padding: '0 8px', background, color: kind === 'context' ? 'inherit' : color, fontFamily: V.mono, fontSize: 11, lineHeight: '17px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
            line.length === 0 ? ' ' : line,
          )
        }),
      ),
    )
  }

  /** @param {{ title: string, text?: string, error?: boolean, truncated?: boolean, exact?: boolean, onClose: Function, t: Function }} props */
  function DiffModal(props) {
    return h(
      C.Modal,
      {
        title: props.title,
        onClose: props.onClose,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { onClick: props.onClose }, props.t('common.close')),
        ),
      },
      props.error === true
        ? h(C.Notice, { tone: 'danger' }, props.t('agents.diffUnavailable'))
        : h(DiffView, { text: props.text ?? '', truncated: props.truncated === true, exact: props.exact, t: props.t }),
    )
  }

  /**
   * Save confirmation: shows the exact diff that will be written and states that
   * the current file is backed up first. The primary action names both effects.
   * @param {{ metadata: any, diff: any, t: Function, busy: boolean, onClose: Function, onConfirm: Function }} props
   */
  function SaveConfirm(props) {
    const { t, metadata, diff } = props
    const close = () => { if (!props.busy) props.onClose() }
    const diffReady = diff !== null && diff !== undefined && diff.status === 'ready'
    return h(
      C.Modal,
      {
        title: t('agents.saveConfirmTitle'),
        tone: 'warning',
        onClose: close,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { tone: 'ghost', onClick: close, disabled: props.busy }, t('common.cancel')),
          h(
            C.Btn,
            { tone: 'primary', onClick: props.onConfirm, disabled: props.busy || !diffReady, icon: 'check' },
            props.busy ? t('agents.saving') : t('agents.saveConfirmCta'),
          ),
        ),
      },
      h(C.KeyValues, {
        items: [
          { label: t('common.path'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(metadata.path || '')) },
          { label: t('agents.bytes'), value: `${ACC.l10n.bytes(metadata.bytes, t)} → ${ACC.l10n.bytes(diff.nextBytes === undefined ? metadata.bytes : diff.nextBytes, t)}` },
        ],
      }),
      h(C.Notice, { tone: 'info' }, t('agents.saveConfirmBackup')),
      h(C.Notice, { tone: 'warn' }, t('agents.saveConfirmScope')),
      diff.status === 'loading'
        ? h(C.Loading, { label: t('agents.diffLoading') })
        : diff.error !== undefined
          ? h(C.Notice, { tone: 'danger' }, t('agents.diffUnavailable'))
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              h('div', { className: 'acc-section-title' }, diff.added === undefined && diff.removed === undefined ? t('agents.diffTitle') : t('agents.addedRemoved', { added: String(diff.added === undefined ? '—' : diff.added), removed: String(diff.removed === undefined ? '—' : diff.removed) })),
              h(DiffView, { text: diff.text, truncated: diff.truncated === true, exact: diff.exact, t }),
            ),
    )
  }

  /**
   * Backups modal: one modal renders the list, a backup's diff, or the restore
   * confirmation, so a restore confirmation never stacks a second dialog.
   * @param {{ t: Function, status: string, error: any, list: any, busy: boolean,
   *   view: any, diff: any, onClose: Function, onBackToList: Function,
   *   onRestore: Function, onConfirmRestore: Function, onCancelRestore: Function,
   *   onDiff: Function, onRefresh: Function }} props
   */
  function BackupsModal(props) {
    const { t, view } = props
    const restoring = view !== null && view.kind === 'restore'
    const diffing = view !== null && view.kind === 'diff'
    let title = t('agents.backupsTitle')
    let tone
    let body
    let footer
    if (restoring) {
      title = t('agents.restoreConfirmTitle')
      tone = 'warning'
      body = [
        h('div', { key: 'body' }, t('agents.restoreConfirmBody', { name: String(view.backup.name) })),
        h(C.Notice, { key: 'danger', tone: 'warn' }, t('agents.restoreConfirmDanger')),
        h(C.Notice, { key: 'scope', tone: 'info' }, t('agents.restoreScope')),
        props.dirty === true ? h(C.Notice, { key: 'draft', tone: 'warn' }, t('agents.restoreDirtyWarning')) : null,
      ]
      footer = h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'flex-end' } },
        h(C.Btn, { onClick: props.onCancelRestore, disabled: props.busy }, t('common.cancel')),
        h(C.Btn, { tone: 'danger', disabled: props.busy, onClick: props.onConfirmRestore }, props.busy ? t('agents.restoring') : t('agents.restoreCta')),
      )
    } else if (diffing) {
      title = `${t('agents.backupDiff')}: ${view.name}`
      body = props.diff === null || props.diff.status === 'loading'
        ? h(C.Loading, { label: t('agents.diffLoading') })
        : props.diff.status === 'error'
          ? h(C.Notice, { tone: 'danger' }, t('agents.diffUnavailable'))
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
              h(
                'div',
                { className: 'acc-section-title' },
                props.diff.added === undefined && props.diff.removed === undefined
                  ? t('agents.diffTitle')
                  : t('agents.addedRemoved', { added: String(props.diff.added === undefined ? '—' : props.diff.added), removed: String(props.diff.removed === undefined ? '—' : props.diff.removed) }),
              ),
              h(DiffView, { text: props.diff.text, truncated: props.diff.truncated === true, exact: props.diff.exact, t }),
            )
      footer = h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'flex-end' } },
        h(C.Btn, { onClick: props.onBackToList }, t('agents.backToList')),
        h(C.Btn, { onClick: props.onClose }, t('common.close')),
      )
    } else {
      const list = props.list
      if (props.status === 'error') {
        body = h(C.ErrorBox, { error: props.error, onRetry: props.onRefresh, label: t('agents.backupsFailed') })
      } else if (list === null) {
        body = h(C.Loading, { label: t('common.loading') })
      } else {
        const items = Array.isArray(list.items) ? list.items : []
        body = h(C.Table, {
          columns: [
            {
              key: 'createdAt',
              label: t('agents.backupTime'),
              render: (row) =>
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                  h('span', { style: { fontSize: 11 } }, ACC.l10n.dateTime(row.createdAt, t)),
                  h('span', { className: 'acc-muted', style: { fontSize: 11 } }, ACC.l10n.relTime(row.createdAt, t)),
                  row.note ? h('span', { className: 'acc-muted', style: { fontSize: 11 } }, String(row.note)) : null,
                ),
            },
            { key: 'bytes', label: t('agents.backupBytes'), align: 'right', render: (row) => ACC.fmt.bytes(row.bytes) },
            {
              key: 'actions',
              label: '',
              align: 'right',
              render: (row) =>
                h(
                  'div',
                  { className: 'acc-row', style: { gap: 4, justifyContent: 'flex-end' } },
                  h(C.Btn, { tone: 'ghost', onClick: () => props.onDiff(row) }, t('agents.backupDiff')),
                  h(C.Btn, { tone: 'danger', disabled: props.busy, onClick: () => props.onRestore(row) }, t('agents.restore')),
                ),
            },
          ],
          rows: items,
          rowKey: 'name',
          empty: h(C.Empty, {
            title: t('agents.noBackups'),
            hint: t('agents.noBackupsHint'),
            icon: 'inbox',
            action: h(C.Btn, { onClick: props.onRefresh, icon: 'retry' }, t('agents.noBackupsAction')),
          }),
        })
      }
      footer = h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'flex-end' } },
        h(C.Btn, { onClick: props.onClose }, t('common.close')),
      )
    }
    return h(C.Modal, { title, tone, onClose: props.onClose, footer }, body)
  }

  const TEMPLATE_CATEGORY_IDS = ['agents', 'convention', 'persona', 'tooling', 'diagnostics']

  /** @param {unknown} content @returns {string[]} */
  function templatePlaceholders(content) {
    const out = []
    const source = String(content === null || content === undefined ? '' : content)
    const pattern = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,39})\s*\}\}/g
    let match = pattern.exec(source)
    while (match !== null) {
      if (!out.includes(match[1])) out.push(match[1])
      match = pattern.exec(source)
    }
    return out
  }

  /** Only non-empty values are sent so the backend can apply declared defaults. */
  function nonEmptyValues(values) {
    const out = {}
    if (values === null || typeof values !== 'object') return out
    for (const [name, value] of Object.entries(values)) {
      if (typeof value === 'string' && value.length > 0) out[name] = value
    }
    return out
  }

  /** @param {any} item */
  function isBuiltinTemplate(item) {
    return item !== null && typeof item === 'object' && (item.builtin === true || item.source === 'builtin')
  }

  /** @param {any} item */
  function isUserTemplate(item) {
    return item !== null && typeof item === 'object' && item.source === 'user'
  }

  /** @param {any} item @param {'zh' | 'en'} language */
  function templateTitle(item, language) {
    const title = item !== null && typeof item === 'object' ? localized(item.title, language) : ''
    if (title.length > 0) return title
    return item !== null && typeof item === 'object' && typeof item.id === 'string' ? item.id : ''
  }

  /** @param {string} docPath @param {string} target @returns {string} sibling path for a relative target */
  function suggestedTargetPath(docPath, target) {
    if (typeof docPath !== 'string' || docPath.length === 0) return ''
    if (typeof target !== 'string' || target.length === 0) return ''
    const normalized = target.replace(/\\/g, '/')
    if (normalized.startsWith('/') || normalized.split('/').includes('..')) return ''
    const slash = Math.max(docPath.lastIndexOf('/'), docPath.lastIndexOf('\\'))
    const directory = slash >= 0 ? docPath.slice(0, slash + 1) : ''
    return `${directory}${normalized}`
  }

  /** @param {unknown} value @returns {string} */
  function shortHash(value) {
    return typeof value === 'string' && value.length > 0 ? value.slice(0, 16) : '—'
  }

  /**
   * Write-to-file flow for one template: explicit preview through
   * `templates.preview`, an inline confirmation that states the backup and the
   * editor reload, then `templates.apply` with the previewed `currentHash`.
   * Never previews or applies on mount; every RPC is user-triggered.
   * @param {{ t: Function, templateId: string, templateTarget: string, docPath: string,
   *   provided: Record<string, string>, valuesKey: string, blockingMissing: string[],
   *   dirty: boolean, onApplied?: Function }} props
   */
  function TemplateWriteFlow(props) {
    const { t, templateId, templateTarget, docPath, provided, valuesKey, blockingMissing, dirty } = props
    const [target, setTarget] = ACC.useState(typeof docPath === 'string' ? docPath : '')
    const [preview, setPreview] = ACC.useState({ status: 'idle' })
    const [previewing, setPreviewing] = ACC.useState(false)
    const [confirmOpen, setConfirmOpen] = ACC.useState(false)
    const [applying, setApplying] = ACC.useState(false)
    const [applyError, setApplyError] = ACC.useState(null)
    const [applied, setApplied] = ACC.useState(null)
    const seqRef = ACC.useRef(0)
    const templateKeyRef = ACC.useRef(`${templateId}\u0000${docPath}`)
    const valuesTargetKeyRef = ACC.useRef(`${valuesKey}\u0000${target}`)

    ACC.useEffect(() => {
      const key = `${templateId}\u0000${docPath}`
      if (templateKeyRef.current === key) return
      templateKeyRef.current = key
      valuesTargetKeyRef.current = `${valuesKey}\u0000${typeof docPath === 'string' ? docPath : ''}`
      seqRef.current += 1
      setTarget(typeof docPath === 'string' ? docPath : '')
      setPreview({ status: 'idle' })
      setPreviewing(false)
      setConfirmOpen(false)
      setApplyError(null)
      setApplied(null)
    }, [templateId, docPath])

    ACC.useEffect(() => {
      const key = `${valuesKey}\u0000${target}`
      if (valuesTargetKeyRef.current === key) return
      valuesTargetKeyRef.current = key
      seqRef.current += 1
      setPreview({ status: 'idle' })
      setPreviewing(false)
      setConfirmOpen(false)
      setApplyError(null)
      setApplied(null)
    }, [valuesKey, target])

    ACC.useEffect(() => () => { seqRef.current += 1 }, [])

    async function runPreview() {
      const path = String(target || '').trim()
      if (templateId === '' || path.length === 0 || missingBlocking) return
      const seq = seqRef.current + 1
      seqRef.current = seq
      setPreviewing(true)
      setApplyError(null)
      setApplied(null)
      setConfirmOpen(false)
      try {
        const result = await ACC.api('templates.preview', { id: templateId, path, variables: provided })
        if (seq !== seqRef.current) return
        setPreview({ status: 'ready', data: result !== null && typeof result === 'object' ? result : {} })
      } catch (error) {
        if (seq !== seqRef.current) return
        setPreview({ status: 'error', error })
      } finally {
        if (seq === seqRef.current) setPreviewing(false)
      }
    }

    async function runApply() {
      if (preview.status !== 'ready' || applying || !canApply) return
      const data = preview.data || {}
      const path = String(target || '').trim()
      setApplying(true)
      setApplyError(null)
      try {
        const result = await ACC.api('templates.apply', { id: templateId, path, variables: provided, expectedHash: data.currentHash })
        setConfirmOpen(false)
        if (result !== null && typeof result === 'object' && result.available === false) {
          setApplied({ unavailable: true, result })
          return
        }
        setApplied({ unavailable: false, result: result !== null && typeof result === 'object' ? result : {} })
        const appliedPath = result !== null && typeof result === 'object' && typeof result.path === 'string' ? result.path : path
        const resolved = result !== null && typeof result === 'object' && typeof result.resolvedPath === 'string' ? result.resolvedPath : ''
        if (typeof props.docPath === 'string' && props.docPath.length > 0 && (appliedPath === props.docPath || resolved === props.docPath || path === props.docPath)) {
          if (typeof props.onApplied === 'function') props.onApplied()
        }
      } catch (error) {
        setConfirmOpen(false)
        setApplyError(error)
      } finally {
        setApplying(false)
      }
    }

    const data = preview.status === 'ready' ? (preview.data || {}) : null
    const ready = data !== null
    const targetText = String(target || '')
    const suggested = suggestedTargetPath(docPath, templateTarget)
    const missingBlocking = Array.isArray(blockingMissing) && blockingMissing.length > 0
    const exists = ready ? data.exists !== false : false
    const writable = ready ? data.writable !== false : false
    const changed = ready ? data.changed !== false : false
    const hasHash = ready && typeof data.currentHash === 'string' && data.currentHash.length > 0
    const canApply = ready && exists && writable && changed && hasHash && !missingBlocking && applied === null && !applying && targetText.trim().length > 0
    const previewDisabled = previewing || templateId === '' || targetText.trim().length === 0 || missingBlocking

    let appliedView = null
    if (applied !== null) {
      if (applied.unavailable === true) {
        appliedView = h(
          C.Notice,
          { tone: 'warn' },
          h('div', null, `${t('templates.applyBlocked')}: ${String(applied.result && applied.result.code ? applied.result.code : 'error')}`),
          hostReason(t, applied.result && applied.result.reason, 'templates.rawHostText'),
          hostReason(t, applied.result && applied.result.hint, 'templates.rawHostText'),
        )
      } else {
        const result = applied.result || {}
        const before = result.before !== null && typeof result.before === 'object' ? result.before : {}
        const after = result.after !== null && typeof result.after === 'object' ? result.after : {}
        const backup = result.backup !== null && typeof result.backup === 'object' ? result.backup : null
        appliedView = h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
          h(C.Notice, { tone: 'success' }, `${t('templates.applyDone')}: ${String(result.path || targetText)}`),
          h(C.KeyValues, {
            items: [
              { label: t('templates.beforeBytes'), value: ACC.l10n.bytes(before.bytes, t) },
              { label: t('templates.afterBytes'), value: ACC.l10n.bytes(after.bytes, t) },
              { label: t('templates.hash'), value: h('span', { className: 'acc-mono', style: { fontSize: 11 } }, `${shortHash(before.hash)} → ${shortHash(after.hash)}`) },
              { label: t('templates.backup'), value: backup === null ? '—' : h('span', { className: 'acc-mono', style: { fontSize: 11 } }, String(backup.name || backup)) },
            ],
          }),
        )
      }
    }

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
      h(
        C.Card,
        { title: t('templates.writeTitle'), subtitle: t('templates.writeHint') },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
          h(
            'div',
            { className: 'acc-field' },
            h('label', { className: 'acc-label', htmlFor: 'acc-template-path' }, t('templates.pathLabel')),
            h('input', {
              id: 'acc-template-path',
              className: 'acc-input acc-mono',
              type: 'text',
              value: targetText,
              placeholder: typeof docPath === 'string' && docPath.length > 0 ? docPath : 'AGENTS.md',
              spellCheck: 'false',
              onChange: (event) => setTarget(event.target.value),
            }),
            h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('templates.pathHint')),
            suggested.length > 0 && suggested !== targetText && suggested !== docPath
              ? h(
                  'div',
                  { className: 'acc-row', style: { gap: 6 } },
                  h('span', { style: { fontSize: 11, color: V.secondary } }, t('templates.targetSuggested', { target: String(templateTarget) })),
                  h(C.Btn, { tone: 'ghost', onClick: () => setTarget(suggested) }, t('templates.useTarget', { target: String(templateTarget) })),
                )
              : null,
          ),
          h(
            C.Toolbar,
            null,
            h(C.Btn, { onClick: runPreview, disabled: previewDisabled, icon: 'check', title: missingBlocking ? t('agents.templateMissingRule') : undefined }, previewing ? t('templates.previewing') : t('templates.preview')),
            missingBlocking ? h('span', { style: { fontSize: 11, color: V.secondary } }, t('agents.templateMissingRule')) : null,
          ),
          preview.status === 'error'
            ? h(C.ErrorBox, { error: preview.error, label: t('templates.previewFailed'), onRetry: runPreview })
            : null,
          ready
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
                h(C.KeyValues, {
                  items: [
                    { label: t('common.path'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(data.path || targetText)) },
                    {
                      label: t('templates.addedRemoved', { added: data.added === undefined ? '—' : String(data.added), removed: data.removed === undefined ? '—' : String(data.removed) }),
                      value: `${ACC.l10n.bytes(data.currentBytes, t)} → ${ACC.l10n.bytes(data.nextBytes, t)}`,
                    },
                    { label: t('templates.writable'), value: exists ? (writable ? t('templates.writable') : t('templates.notWritable')) : t('templates.existsMissing') },
                  ],
                }),
                !exists ? h(C.Notice, { tone: 'warn' }, t('templates.existsMissing')) : null,
                exists && !writable ? h(C.Notice, { tone: 'warn' }, t('templates.notWritable')) : null,
                changed
                  ? h(DiffView, { text: data.diff === undefined || data.diff === null ? '' : String(data.diff), truncated: data.diffTruncated === true, exact: data.exact, t })
                  : h(C.Notice, { tone: 'success' }, t('templates.noChanges')),
                h(
                  C.Toolbar,
                  null,
                  h(C.Btn, { onClick: () => { if (canApply) setConfirmOpen(true) }, disabled: !canApply }, t('templates.apply')),
                  h('span', { style: { fontSize: 11, color: V.secondary } }, t('templates.applySafety')),
                ),
                confirmOpen && ready
                  ? h(
                      'div',
                      {
                        role: 'group',
                        'aria-label': t('templates.applyTitle'),
                        style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', border: `0.5px solid ${V.border}`, borderRadius: V.radiusSm, minWidth: 0 },
                      },
                      h('div', { className: 'acc-section-title' }, t('templates.applyTitle')),
                      h(C.KeyValues, {
                        items: [
                          { label: t('common.path'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(data.path || targetText)) },
                          {
                            label: t('templates.addedRemoved', {
                              added: data.added !== undefined ? String(data.added) : '—',
                              removed: data.removed !== undefined ? String(data.removed) : '—',
                            }),
                            value: `${ACC.l10n.bytes(data.currentBytes, t)} → ${ACC.l10n.bytes(data.nextBytes, t)}`,
                          },
                        ],
                      }),
                      h(C.Notice, { tone: 'warn' }, t('templates.applyConfirmBackup')),
                      dirty === true ? h(C.Notice, { tone: 'warn' }, t('templates.applyConfirmDirty')) : null,
                      h(C.Notice, { tone: 'info' }, t('templates.applySafety')),
                      h(
                        'div',
                        { className: 'acc-row', style: { justifyContent: 'flex-end', gap: 6 } },
                        h(C.Btn, { onClick: () => { if (!applying) setConfirmOpen(false) }, disabled: applying }, t('common.cancel')),
                        h(C.Btn, { tone: 'primary', onClick: runApply, disabled: applying || !canApply }, applying ? t('templates.applying') : t('templates.confirmApplyCta')),
                      ),
                    )
                  : null,
              )
            : null,
          applyError !== null
            ? h(C.ErrorBox, {
                error: applyError,
                label: applyError && applyError.code === 'conflict' ? t('templates.conflictTitle') : t('templates.applyFailed'),
                onRetry: applyError && applyError.code === 'conflict' ? runPreview : undefined,
              })
            : null,
          applyError !== null && applyError && applyError.code === 'conflict' ? h(C.Notice, { tone: 'warn' }, t('templates.conflictHint')) : null,
          appliedView,
        ),
      ),
    )
  }

  /**
   * Manage view: user template list plus create / edit / import / export / delete.
   * Built-in templates are read-only and never appear here. Every action refreshes
   * the shared list through `onReload` and keeps the current selection valid.
   * This component is always mounted by the modal (it returns null while the use
   * tab is active) so its hook cells stay in one stable position.
   * @param {{ active: boolean, t: Function, language: 'zh' | 'en', items: any[], categories: string[],
   *   listStatus: string, loadedOnce: boolean, listError?: any,
   *   onReload: Function, onSelectionRemoved?: Function }} props
   */
  function TemplateManagePanel(props) {
    const { t, language, items, categories } = props
    const [form, setForm] = ACC.useState(null)
    const [formLoading, setFormLoading] = ACC.useState(false)
    const [formError, setFormError] = ACC.useState(null)
    const [importOpen, setImportOpen] = ACC.useState(false)
    const [importText, setImportText] = ACC.useState('')
    const [importOverwrite, setImportOverwrite] = ACC.useState(false)
    const [importError, setImportError] = ACC.useState(null)
    const [importConflict, setImportConflict] = ACC.useState(false)
    const [busy, setBusy] = ACC.useState('')
    const [notice, setNotice] = ACC.useState(null)
    const [error, setError] = ACC.useState(null)
    const [exportState, setExportState] = ACC.useState(null)
    const [deleteTarget, setDeleteTarget] = ACC.useState(null)
    const [downloaded, setDownloaded] = ACC.useState(false)
    const [downloadUnavailable, setDownloadUnavailable] = ACC.useState(false)
    const [copyState, setCopyState] = ACC.useState('idle')
    const editSeqRef = ACC.useRef(0)
    const download = useDownload()
    if (props.active !== true) return null
    if (props.listStatus === 'loading' && props.loadedOnce !== true) {
      return h(C.Loading, { label: t('agents.templatesLoading'), list: true })
    }
    if (props.listStatus === 'error' && items.length === 0) {
      return h(C.ErrorBox, { error: props.listError, onRetry: props.onReload, label: t('agents.templatesFailed') })
    }
    const userItems = (Array.isArray(items) ? items : []).filter((item) => isUserTemplate(item))
    const categoryOptions = Array.isArray(categories) && categories.length > 0 ? categories : TEMPLATE_CATEGORY_IDS

    function copyExport() {
      const text = exportState !== null ? exportState.text : ''
      if (text.length === 0) {
        setCopyState('failed')
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(text).then(() => setCopyState('done'), () => setCopyState('failed'))
        return
      }
      setCopyState('failed')
    }

    function setField(field, value) {
      setForm((previous) => (previous === null ? previous : { ...previous, [field]: value }))
    }

    function openCreate() {
      editSeqRef.current += 1
      setImportOpen(false)
      setImportError(null)
      setImportConflict(false)
      setFormError(null)
      setNotice(null)
      setError(null)
      setForm({
        kind: 'create',
        id: '',
        category: 'agents',
        titleZh: '',
        titleEn: '',
        descZh: '',
        descEn: '',
        target: 'AGENTS.md',
        tags: '',
        content: '',
        variables: [],
      })
      setFormLoading(false)
    }

    async function openEdit(item) {
      editSeqRef.current += 1
      const seq = editSeqRef.current
      setImportOpen(false)
      setImportError(null)
      setImportConflict(false)
      setFormError(null)
      setNotice(null)
      setError(null)
      setForm({
        kind: 'edit',
        id: String(item.id || ''),
        category: typeof item.category === 'string' && TEMPLATE_CATEGORY_IDS.includes(item.category) ? item.category : 'agents',
        titleZh: item.title !== null && typeof item.title === 'object' && typeof item.title.zh === 'string' ? item.title.zh : '',
        titleEn: item.title !== null && typeof item.title === 'object' && typeof item.title.en === 'string' ? item.title.en : '',
        descZh: item.description !== null && typeof item.description === 'object' && typeof item.description.zh === 'string' ? item.description.zh : '',
        descEn: item.description !== null && typeof item.description === 'object' && typeof item.description.en === 'string' ? item.description.en : '',
        target: typeof item.target === 'string' && item.target.length > 0 ? item.target : 'AGENTS.md',
        tags: Array.isArray(item.tags) ? item.tags.join(', ') : '',
        content: '',
        variables: [],
      })
      setFormLoading(true)
      try {
        const detail = await ACC.api('templates.get', { id: item.id })
        if (seq !== editSeqRef.current) return
        setForm((previous) => (previous !== null && previous.kind === 'edit' && previous.id === item.id
          ? {
              ...previous,
              content: detail !== null && typeof detail === 'object' && typeof detail.content === 'string' ? detail.content : '',
              variables: detail !== null && typeof detail === 'object' && Array.isArray(detail.variables) ? detail.variables : [],
              category: detail !== null && typeof detail === 'object' && typeof detail.category === 'string' && TEMPLATE_CATEGORY_IDS.includes(detail.category) ? detail.category : previous.category,
              target: detail !== null && typeof detail === 'object' && typeof detail.target === 'string' ? detail.target : previous.target,
              tags: detail !== null && typeof detail === 'object' && Array.isArray(detail.tags) ? detail.tags.join(', ') : previous.tags,
            }
          : previous))
      } catch (failure) {
        if (seq === editSeqRef.current) setFormError(failure)
      } finally {
        if (seq === editSeqRef.current) setFormLoading(false)
      }
    }

    function closeForm() {
      editSeqRef.current += 1
      setForm(null)
      setFormLoading(false)
      setFormError(null)
    }

    function buildDocument(current) {
      const placeholders = templatePlaceholders(current.content)
      const existing = Array.isArray(current.variables) ? current.variables : []
      const variables = placeholders.map((name) => {
        const match = existing.find((variable) => variable !== null && typeof variable === 'object' && variable.name === name)
        return match === undefined ? { name } : { ...match, name }
      })
      const titleZh = current.titleZh.trim()
      const titleEn = current.titleEn.trim()
      const descZh = current.descZh.trim()
      const descEn = current.descEn.trim()
      const target = current.target.trim()
      const document_ = {
        schemaVersion: 1,
        id: current.id.trim(),
        category: current.category,
        title: { zh: titleZh, en: titleEn },
        ...(target.length > 0 ? { target } : {}),
        tags: current.tags.split(',').map((tag) => tag.trim()).filter((tag) => tag.length > 0),
        variables,
        content: current.content,
      }
      if (descZh.length > 0 || descEn.length > 0) {
        document_.description = { zh: descZh.length > 0 ? descZh : titleZh, en: descEn.length > 0 ? descEn : titleEn }
      }
      return document_
    }

    const idPattern = /^[a-z0-9][a-z0-9._-]{0,79}$/
    const formIsEdit = form !== null && form.kind === 'edit'
    const formId = form !== null ? form.id.trim() : ''
    const idMissing = form !== null && form.kind === 'create' && formId.length === 0
    const idInvalid = form !== null && formId.length > 0 && !idPattern.test(formId)
    const titleZhMissing = form !== null && form.titleZh.trim().length === 0
    const titleEnMissing = form !== null && form.titleEn.trim().length === 0
    const contentMissing = form !== null && form.content.trim().length === 0
    const targetTrim = form !== null ? form.target.trim() : ''
    const targetInvalid = targetTrim.length > 0 && (targetTrim.startsWith('/') || targetTrim.split('/').includes('..'))
    const formInvalid = idMissing || idInvalid || titleZhMissing || titleEnMissing || contentMissing || targetInvalid

    async function saveForm() {
      if (form === null || formInvalid || formLoading || busy !== '') return
      setBusy('save')
      setFormError(null)
      setNotice(null)
      setError(null)
      try {
        const document_ = buildDocument(form)
        if (form.kind === 'edit') {
          await ACC.api('templates.update', { id: form.id, template: document_ })
        } else {
          await ACC.api('templates.create', { template: document_ })
        }
        editSeqRef.current += 1
        setForm(null)
        setFormLoading(false)
        setNotice(t('templates.saved'))
        if (typeof props.onReload === 'function') props.onReload()
      } catch (failure) {
        setFormError(failure)
      } finally {
        setBusy('')
      }
    }

    function openImport() {
      editSeqRef.current += 1
      setForm(null)
      setFormError(null)
      setImportOpen(true)
      setImportError(null)
      setImportConflict(false)
      setNotice(null)
      setError(null)
    }

    function closeImport() {
      setImportOpen(false)
      setImportError(null)
      setImportConflict(false)
    }

    async function runImport(overwrite) {
      if (busy !== '') return
      let parsed
      try {
        parsed = JSON.parse(importText)
      } catch (parseError) {
        setImportConflict(false)
        setImportError(Object.assign(new Error(t('templates.importParseFailed')), {
          code: 'bad_request',
          hint: String(parseError && parseError.message ? parseError.message : parseError),
        }))
        return
      }
      setBusy('import')
      setImportError(null)
      setImportConflict(false)
      setNotice(null)
      setError(null)
      try {
        const result = await ACC.api('templates.import', { document: parsed, overwrite: overwrite === true })
        const importedId = result !== null && typeof result === 'object' && typeof result.imported === 'string'
          ? result.imported
          : (parsed !== null && typeof parsed === 'object' && typeof parsed.id === 'string' ? parsed.id : '')
        setImportOpen(false)
        setImportText('')
        setImportOverwrite(false)
        setNotice(`${t('templates.imported')}: ${importedId}`)
        if (typeof props.onReload === 'function') props.onReload()
      } catch (failure) {
        if (failure && failure.code === 'conflict') setImportConflict(true)
        setImportError(failure)
      } finally {
        setBusy('')
      }
    }

    async function openExport(item) {
      if (busy !== '') return
      setBusy('export')
      setNotice(null)
      setError(null)
      setDownloaded(false)
      setDownloadUnavailable(false)
      try {
        const result = await ACC.api('templates.export', { id: item.id })
        const document_ = result !== null && typeof result === 'object' && result.document !== undefined ? result.document : { id: item.id }
        const text = JSON.stringify(document_, null, 2)
        const filename = result !== null && typeof result === 'object' && typeof result.filename === 'string' && result.filename.length > 0
          ? result.filename
          : `${item.id}.json`
        setExportState({ id: item.id, filename, text })
        const ok = download({ filename, mime: 'application/json;charset=utf-8', text })
        setDownloaded(ok === true)
        setDownloadUnavailable(ok !== true)
      } catch (failure) {
        setError(failure)
      } finally {
        setBusy('')
      }
    }

    function openDelete(item) {
      setNotice(null)
      setError(null)
      setDeleteTarget(item)
    }

    async function confirmDelete() {
      if (deleteTarget === null || busy !== '') return
      const id = String(deleteTarget.id || '')
      setBusy('delete')
      setNotice(null)
      setError(null)
      try {
        await ACC.api('templates.delete', { id, confirm: true })
        setDeleteTarget(null)
        setNotice(t('templates.deleted'))
        if (typeof props.onSelectionRemoved === 'function') props.onSelectionRemoved(id)
        if (typeof props.onReload === 'function') props.onReload()
      } catch (failure) {
        setDeleteTarget(null)
        setError(failure)
      } finally {
        setBusy('')
      }
    }

    const renderForm = form === null ? null : h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 10, padding: '10px 12px', border: `0.5px solid ${V.border}`, borderRadius: V.radiusSm, minWidth: 0 } },
      h('div', { className: 'acc-section-title' }, formIsEdit ? t('templates.editTitle') : t('templates.newTitle')),
      formLoading ? h(C.Loading, { label: t('templates.formLoading') }) : null,
      formError !== null ? h(C.ErrorBox, { error: formError, label: t('templates.saveFailed') }) : null,
      h(
        'div',
        { className: 'acc-grid-2' },
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-id' }, t('templates.form.id')),
          h('input', {
            id: 'acc-template-form-id',
            className: 'acc-input acc-mono',
            type: 'text',
            value: form.id,
            disabled: formIsEdit,
            placeholder: 'my-template',
            'aria-invalid': idMissing || idInvalid ? 'true' : undefined,
            onChange: (event) => setField('id', event.target.value),
          }),
          h('span', { style: { fontSize: 11, color: idInvalid ? V.danger : V.secondary } }, idInvalid ? t('templates.form.idInvalid') : t('templates.form.idHint')),
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-category' }, t('templates.form.category')),
          h(
            'select',
            { id: 'acc-template-form-category', className: 'acc-select', value: form.category, onChange: (event) => setField('category', event.target.value) },
            categoryOptions.map((id) => h('option', { key: id, value: id }, t(`templates.category.${id}`))),
          ),
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-title-zh' }, t('templates.form.titleZh')),
          h('input', {
            id: 'acc-template-form-title-zh',
            className: 'acc-input',
            type: 'text',
            value: form.titleZh,
            'aria-invalid': titleZhMissing ? 'true' : undefined,
            onChange: (event) => setField('titleZh', event.target.value),
          }),
          titleZhMissing ? h('span', { style: { fontSize: 11, color: V.danger } }, t('templates.form.required')) : null,
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-title-en' }, t('templates.form.titleEn')),
          h('input', {
            id: 'acc-template-form-title-en',
            className: 'acc-input',
            type: 'text',
            value: form.titleEn,
            'aria-invalid': titleEnMissing ? 'true' : undefined,
            onChange: (event) => setField('titleEn', event.target.value),
          }),
          titleEnMissing ? h('span', { style: { fontSize: 11, color: V.danger } }, t('templates.form.required')) : null,
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-desc-zh' }, t('templates.form.descZh')),
          h('input', { id: 'acc-template-form-desc-zh', className: 'acc-input', type: 'text', value: form.descZh, onChange: (event) => setField('descZh', event.target.value) }),
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-desc-en' }, t('templates.form.descEn')),
          h('input', { id: 'acc-template-form-desc-en', className: 'acc-input', type: 'text', value: form.descEn, onChange: (event) => setField('descEn', event.target.value) }),
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-target' }, t('templates.form.target')),
          h('input', {
            id: 'acc-template-form-target',
            className: 'acc-input acc-mono',
            type: 'text',
            value: form.target,
            'aria-invalid': targetInvalid ? 'true' : undefined,
            onChange: (event) => setField('target', event.target.value),
          }),
          targetInvalid ? h('span', { style: { fontSize: 11, color: V.danger } }, t('templates.form.targetInvalid')) : null,
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-tags' }, t('templates.form.tags')),
          h('input', { id: 'acc-template-form-tags', className: 'acc-input', type: 'text', value: form.tags, onChange: (event) => setField('tags', event.target.value) }),
        ),
      ),
      h(
        'div',
        { className: 'acc-field' },
        h('label', { className: 'acc-label', htmlFor: 'acc-template-form-content' }, t('templates.form.content')),
        h('textarea', {
          id: 'acc-template-form-content',
          className: 'acc-textarea',
          value: form.content,
          rows: 10,
          spellCheck: false,
          'aria-invalid': contentMissing ? 'true' : undefined,
          onChange: (event) => setField('content', event.target.value),
        }),
        h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('templates.form.contentHint')),
        h('span', { className: 'acc-muted', style: { fontSize: 11 } }, t('templates.form.variablesNote')),
      ),
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'flex-end' } },
        h(C.Btn, { onClick: closeForm, disabled: busy === 'save' }, t('common.cancel')),
        h(
          C.Btn,
          { tone: 'primary', onClick: saveForm, disabled: busy === 'save' || formLoading || formInvalid },
          busy === 'save' ? t('templates.saving') : formIsEdit ? t('templates.saveEdit') : t('templates.saveCreate'),
        ),
      ),
    )

    const renderImport = !importOpen ? null : h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', border: `0.5px solid ${V.border}`, borderRadius: V.radiusSm, minWidth: 0 } },
      h('div', { className: 'acc-section-title' }, t('templates.importTitle')),
      h('div', { style: { fontSize: 12, color: V.secondary } }, t('templates.importHint')),
      h(
        'div',
        { className: 'acc-field' },
        h('label', { className: 'acc-label', htmlFor: 'acc-template-import' }, t('templates.importDocument')),
        h('textarea', {
          id: 'acc-template-import',
          className: 'acc-textarea',
          value: importText,
          rows: 10,
          spellCheck: false,
          'aria-invalid': importError !== null ? 'true' : undefined,
          onChange: (event) => setImportText(event.target.value),
        }),
      ),
      h(
        'label',
        { htmlFor: 'acc-agents-template-import-overwrite', style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: V.secondary } },
        h('input', {
          id: 'acc-agents-template-import-overwrite',
          type: 'checkbox',
          checked: importOverwrite,
          onChange: (event) => setImportOverwrite(event.target.checked === true),
        }),
        h('span', null, t('templates.importOverwrite')),
      ),
      h('span', { style: { fontSize: 11, color: V.secondary } }, t('templates.importOverwriteHint')),
      importConflict ? h(C.Notice, { tone: 'warn' }, t('templates.importConflictHint')) : null,
      importError !== null ? h(C.ErrorBox, { error: importError, label: t('templates.importFailed') }) : null,
      h(
        'div',
        { className: 'acc-row', style: { justifyContent: 'flex-end' } },
        h(C.Btn, { onClick: closeImport, disabled: busy === 'import' }, t('common.cancel')),
        importConflict ? h(C.Btn, { onClick: () => runImport(true), disabled: busy === 'import' }, t('templates.importOverwriteAction')) : null,
        h(
          C.Btn,
          { tone: 'primary', onClick: () => runImport(importOverwrite), disabled: busy === 'import' || importText.trim().length === 0 },
          busy === 'import' ? t('templates.importing') : t('templates.importRun'),
        ),
      ),
    )

    const listView = userItems.length === 0
      ? h(C.Empty, {
          title: t('templates.manageEmpty'),
          hint: t('templates.manageEmptyHint'),
          icon: 'inbox',
          action: h(C.Btn, { tone: 'primary', onClick: openCreate }, t('templates.create')),
        })
      : h(
          'div',
          { className: 'acc-list' },
          userItems.map((item) => {
            const title = templateTitle(item, language)
            const description = localized(item.description, language)
            const category = typeof item.category === 'string' && TEMPLATE_CATEGORY_IDS.includes(item.category) ? item.category : 'agents'
            const variableCount = typeof item.variableCount === 'number' ? item.variableCount : (Array.isArray(item.placeholders) ? item.placeholders.length : 0)
            return h(
              'div',
              { key: item.id, className: 'acc-list-item', style: { flexDirection: 'column', alignItems: 'stretch', gap: 4, cursor: 'default' } },
              h(
                'div',
                { className: 'acc-row', style: { gap: 6 } },
                h('strong', { style: { minWidth: 0, ...S.clamp } }, title),
                h(C.Badge, { tone: 'info' }, t(`templates.category.${category}`)),
                item.invalid === true ? h(C.Badge, { tone: 'danger' }, t('templates.invalid')) : null,
                h('span', { className: 'acc-grow' }),
                h('span', { className: 'acc-mono', style: { fontSize: 11, maxWidth: 120 }, title: String(item.id || '') }, String(item.id || '')),
              ),
              h(
                'div',
                { className: 'acc-row', style: { gap: 8, fontSize: 11, color: V.secondary } },
                description ? h('span', { style: { minWidth: 0, flex: '1 1 auto', ...S.clamp }, title: description }, description) : null,
                h('span', null, `${t('templates.variables')} ${variableCount}`),
                typeof item.target === 'string' && item.target.length > 0 ? h('span', null, `${t('templates.targetShort')} ${item.target}`) : null,
                item.updatedAt ? h('span', null, ACC.l10n.dateTime(item.updatedAt, t)) : null,
              ),
              item.invalid === true && typeof item.reason === 'string' && item.reason.length > 0
                ? h('div', { style: { fontSize: 11, color: V.danger } }, hostReason(t, item.reason, 'templates.rawHostText'))
                : null,
              h(
                'div',
                { className: 'acc-row', style: { gap: 6 } },
                h(C.Btn, { tone: 'ghost', onClick: () => openEdit(item), disabled: busy !== '' || item.invalid === true }, t('templates.edit')),
                h(C.Btn, { tone: 'ghost', onClick: () => openExport(item), disabled: busy !== '' || item.invalid === true }, t('templates.export')),
                h(C.Btn, { tone: 'danger', onClick: () => openDelete(item), disabled: busy !== '' }, t('templates.delete')),
              ),
            )
          }),
        )

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
      h(
        'div',
        { className: 'acc-row', style: { gap: 6, justifyContent: 'space-between' } },
        h('div', { className: 'acc-section-title' }, t('templates.manageTitle')),
        h(
          'div',
          { className: 'acc-row', style: { gap: 6 } },
          h(C.Btn, { tone: 'primary', onClick: openCreate, disabled: busy !== '' }, t('templates.create')),
          importOpen ? null : h(C.Btn, { onClick: openImport, disabled: busy !== '' }, t('templates.import')),
          h(C.Btn, { tone: 'ghost', onClick: props.onReload, icon: 'retry', ariaLabel: t('templates.refreshList'), disabled: busy !== '' }, t('templates.refresh')),
        ),
      ),
      h(C.Notice, { tone: 'info' }, t('templates.manageBuiltinNote')),
      notice !== null ? h(C.Notice, { tone: 'success' }, notice) : null,
      error !== null ? h(C.ErrorBox, { error, label: t('templates.failed') }) : null,
      renderForm,
      renderImport,
      listView,
      exportState !== null
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', border: `0.5px solid ${V.border}`, borderRadius: V.radiusSm, minWidth: 0 } },
            h('div', { className: 'acc-section-title' }, t('templates.exportTitle')),
            h(C.Notice, { tone: 'info' }, t('templates.exportHint')),
            downloadUnavailable ? h(C.Notice, { tone: 'warn' }, t('templates.exportUnavailable')) : null,
            h(C.Code, { text: exportState.text }),
            h(
              'div',
              { className: 'acc-row', style: { justifyContent: 'flex-end', gap: 6 } },
              h(C.Btn, { onClick: copyExport }, copyState === 'done' ? t('templates.copied') : copyState === 'failed' ? t('templates.copyFailed') : t('templates.copy')),
              h(
                C.Btn,
                {
                  tone: 'primary',
                  onClick: () => {
                    const ok = download({ filename: exportState.filename, mime: 'application/json;charset=utf-8', text: exportState.text })
                    setDownloaded(ok === true)
                    setDownloadUnavailable(ok !== true)
                  },
                },
                downloaded ? t('templates.downloaded') : t('templates.download'),
              ),
              h(
                C.Btn,
                { onClick: () => { setExportState(null); setDownloaded(false); setDownloadUnavailable(false); setCopyState('idle') } },
                t('templates.exportClose'),
              ),
            ),
          )
        : null,
      deleteTarget !== null
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8, padding: '10px 12px', border: `0.5px solid ${V.border}`, borderRadius: V.radiusSm, minWidth: 0 } },
            h('div', { className: 'acc-section-title' }, t('templates.deleteTitle')),
            h(C.Notice, { tone: 'danger' }, t('templates.deleteConfirm')),
            h('div', { className: 'acc-mono' }, String(deleteTarget.id || '')),
            h('div', { className: 'acc-muted', style: { fontSize: 11 } }, t('templates.deleteScope')),
            h(
              'div',
              { className: 'acc-row', style: { justifyContent: 'flex-end', gap: 6 } },
              h(C.Btn, { onClick: () => { if (busy !== 'delete') setDeleteTarget(null) }, disabled: busy === 'delete' }, t('common.cancel')),
              h(C.Btn, { tone: 'danger', onClick: confirmDelete, disabled: busy === 'delete' }, busy === 'delete' ? t('templates.deleting') : t('templates.deleteCta')),
            ),
          )
        : null,
    )
  }

  /**
   * Templates modal: "use" mode lists every template (built-in and user) with
   * source/category/search filters, variable form, rendered preview and insert
   * confirmation; it also offers a write-to-file flow that previews the diff,
   * confirms, backs up via `templates.apply` and reloads the editor. "Manage"
   * mode covers user-template CRUD, import and export. The built-in template
   * body stays Chinese, and the English UI says so.
   * @param {{ t: Function, docPath: string, dirty?: boolean, onClose: Function, onInsert: Function, onApplied?: Function }} props
   */
  function TemplatesModal(props) {
    const { t, docPath } = props
    const [mode, setMode] = ACC.useState('use')
    const [reloadTick, setReloadTick] = ACC.useState(0)
    const [loadedOnce, setLoadedOnce] = ACC.useState(false)
    const [listState, setListState] = ACC.useState({ status: 'loading', items: [] })
    const [selectedId, setSelectedId] = ACC.useState('')
    const [detailState, setDetailState] = ACC.useState({ status: 'idle', variables: [] })
    const [values, setValues] = ACC.useState({})
    const [preview, setPreview] = ACC.useState({ status: 'idle', id: '' })
    const [insertConfirm, setInsertConfirm] = ACC.useState(false)
    const [sourceFilter, setSourceFilter] = ACC.useState('all')
    const [categoryFilter, setCategoryFilter] = ACC.useState('')
    const [search, setSearch] = ACC.useState('')
    const language = ACC.l10n.lang()
    const valuesKey = JSON.stringify(values)
    const providedKey = JSON.stringify(nonEmptyValues(values))
    const loadedTemplateRef = ACC.useRef('')
    const listRunRef = ACC.useRef(-1)
    const detailRunRef = ACC.useRef('')
    const previewRunRef = ACC.useRef('')
    const previewBaseRef = ACC.useRef('')
    const lastValueEditAtRef = ACC.useRef(0)
    const reloadList = ACC.useCallback(() => setReloadTick((value) => value + 1), [])

    ACC.useEffect(() => {
      if (listRunRef.current === reloadTick) return undefined
      listRunRef.current = reloadTick
      let alive = true
      setListState((previous) => (previous.status === 'ready'
        ? { ...previous, status: 'loading' }
        : { status: 'loading', items: [] }))
      ACC.api('templates.list', {}).then(
        (result) => {
          if (!alive) return
          const all = result !== null && typeof result === 'object' && Array.isArray(result.items)
            ? result.items.filter((item) => item !== null && typeof item === 'object' && typeof item.id === 'string' && item.id.length > 0)
            : []
          const categories = result !== null && typeof result === 'object' && Array.isArray(result.categories)
            ? result.categories
                .map((entry) => (entry !== null && typeof entry === 'object' && typeof entry.id === 'string' ? entry.id : (typeof entry === 'string' ? entry : '')))
                .filter((id) => TEMPLATE_CATEGORY_IDS.includes(id))
            : []
          setListState({
            status: 'ready',
            items: all,
            categories,
            builtin: result !== null && typeof result === 'object' && typeof result.builtin === 'number' ? result.builtin : null,
            user: result !== null && typeof result === 'object' && typeof result.user === 'number' ? result.user : null,
            problem: result !== null && typeof result === 'object' && result.problem !== undefined && result.problem !== null ? String(result.problem) : null,
            truncated: result !== null && typeof result === 'object' && result.truncated === true,
            total: result !== null && typeof result === 'object' && typeof result.total === 'number' ? result.total : all.length,
          })
          setLoadedOnce(true)
          setSelectedId((previous) => {
            if (previous !== '' && all.some((item) => item.id === previous)) return previous
            const firstBuiltin = all.find((item) => isBuiltinTemplate(item))
            if (firstBuiltin !== undefined) return firstBuiltin.id
            return all.length > 0 ? all[0].id : ''
          })
        },
        (error) => {
          if (alive) {
            setListState({ status: 'error', items: [], error })
            setLoadedOnce(true)
          }
        },
      )
      return () => { alive = false }
    }, [reloadTick])

    ACC.useEffect(() => {
      const key = `${mode}\u0000${selectedId}\u0000${docPath}\u0000${reloadTick}`
      if (detailRunRef.current === key) return undefined
      detailRunRef.current = key
      if (mode !== 'use') return undefined
      if (selectedId === '' || typeof docPath !== 'string' || docPath.length === 0) {
        setDetailState({ status: 'idle', variables: [] })
        return undefined
      }
      let alive = true
      setDetailState({ status: 'loading', variables: [] })
      ACC.api('templates.get', { id: selectedId, path: docPath, variables: {} }).then(
        (result) => {
          if (!alive) return
          const declared = result !== null && typeof result === 'object' && Array.isArray(result.variables) ? result.variables : []
          setDetailState({ status: 'ready', variables: declared })
          const switched = loadedTemplateRef.current !== selectedId
          loadedTemplateRef.current = selectedId
          setValues((previous) => {
            const next = {}
            for (const variable of declared) {
              if (variable === null || typeof variable !== 'object' || typeof variable.name !== 'string') continue
              next[variable.name] = switched ? '' : (typeof previous[variable.name] === 'string' ? previous[variable.name] : '')
            }
            return next
          })
        },
        (error) => {
          if (alive) setDetailState({ status: 'error', error, variables: [] })
        },
      )
      return () => { alive = false }
    }, [mode, selectedId, docPath, reloadTick])

    ACC.useEffect(() => {
      const baseKey = `${mode}\u0000${selectedId}\u0000${docPath}\u0000${reloadTick}`
      const key = `${baseKey}\u0000${providedKey}`
      if (previewRunRef.current === key) return undefined
      previewRunRef.current = key
      if (mode !== 'use') {
        previewBaseRef.current = ''
        lastValueEditAtRef.current = 0
        return undefined
      }
      if (selectedId === '' || typeof docPath !== 'string' || docPath.length === 0) {
        previewBaseRef.current = ''
        lastValueEditAtRef.current = 0
        setPreview({ status: 'idle', id: '' })
        return undefined
      }
      let provided = {}
      try {
        provided = JSON.parse(providedKey)
      } catch {
        provided = {}
      }
      const baseChanged = previewBaseRef.current !== baseKey
      let alive = true
      let timer = null
      const controller = new AbortController()
      const start = () => {
        timer = null
        if (!alive) return
        setPreview({ status: 'loading', id: selectedId })
        ACC.api('templates.preview', { id: selectedId, path: docPath, variables: provided }, { signal: controller.signal }).then(
          (result) => {
            if (!alive) return
            const variables = result !== null && typeof result === 'object' && result.variables !== null && typeof result.variables === 'object' ? result.variables : {}
            const missing = Array.isArray(variables.missing) ? variables.missing : (result !== null && typeof result === 'object' && Array.isArray(result.missing) ? result.missing : [])
            setPreview({
              status: 'ready',
              id: selectedId,
              text: String(result !== null && typeof result === 'object' && result.text !== undefined ? result.text : ''),
              missing,
            })
          },
          (error) => {
            if (!alive || (error && error.name === 'AbortError')) return
            setPreview({ status: 'error', id: selectedId, error })
          },
        )
      }
      if (baseChanged) {
        previewBaseRef.current = baseKey
        lastValueEditAtRef.current = 0
        start()
      } else {
        const now = Date.now()
        const previousEdit = lastValueEditAtRef.current
        lastValueEditAtRef.current = now
        // Preview the first edit immediately; rapid consecutive keystrokes
        // coalesce into one trailing request instead of one RPC per character.
        if (previousEdit > 0 && now - previousEdit < 250) timer = setTimeout(start, 250)
        else start()
      }
      return () => {
        alive = false
        if (timer !== null) clearTimeout(timer)
        controller.abort()
      }
    }, [mode, selectedId, docPath, reloadTick, providedKey])

    const allItems = listState.items
    const categoryIds = Array.isArray(listState.categories) && listState.categories.length > 0 ? listState.categories : TEMPLATE_CATEGORY_IDS
    const sourceFiltered = allItems.filter((item) => {
      if (sourceFilter === 'builtin') return isBuiltinTemplate(item)
      if (sourceFilter === 'user') return isUserTemplate(item)
      return true
    })
    const categoryFiltered = categoryFilter === '' ? sourceFiltered : sourceFiltered.filter((item) => item.category === categoryFilter)
    const query = search.trim().toLowerCase()
    const filteredItems = query.length === 0 ? categoryFiltered : categoryFiltered.filter((item) => {
      const title = item.title !== null && typeof item.title === 'object' ? item.title : {}
      const description = item.description !== null && typeof item.description === 'object' ? item.description : {}
      const haystack = [
        item.id,
        title.zh || '',
        title.en || '',
        description.zh || '',
        description.en || '',
        ...(Array.isArray(item.tags) ? item.tags : []),
      ].join(' ').toLowerCase()
      return haystack.includes(query)
    })
    const builtinCount = allItems.filter((item) => isBuiltinTemplate(item)).length
    const userCount = allItems.filter((item) => isUserTemplate(item)).length

    ACC.useEffect(() => {
      if (listState.status !== 'ready') return
      if (filteredItems.length === 0) {
        if (selectedId !== '') {
          setInsertConfirm(false)
          setSelectedId('')
        }
        return
      }
      if (!filteredItems.some((item) => item.id === selectedId)) {
        setInsertConfirm(false)
        setSelectedId(filteredItems[0].id)
      }
    }, [listState.status, listState.items, sourceFilter, categoryFilter, search, selectedId])

    const activePreview = preview.id === selectedId && selectedId !== ''
      ? preview
      : { status: 'loading', id: selectedId, text: '', missing: [] }
    const declaredByName = new Map()
    for (const variable of detailState.variables) {
      if (variable !== null && typeof variable === 'object' && typeof variable.name === 'string') declaredByName.set(variable.name, variable)
    }
    const blockingMissing = activePreview.status === 'ready'
      ? activePreview.missing.filter((name) => {
          const variable = declaredByName.get(name)
          return variable === undefined || variable.required === true
        })
      : []

    const modeTabs = h(
      'div',
      { className: 'acc-tabs', role: 'group', 'aria-label': t('templates.modeLabel') },
      [
        { id: 'use', label: t('templates.modeUse') },
        { id: 'manage', label: t('templates.modeManage') },
      ].map((entry) =>
        h(
          'button',
          {
            key: entry.id,
            type: 'button',
            'aria-pressed': mode === entry.id,
            className: `acc-tab${mode === entry.id ? ' is-active' : ''}`,
            onClick: () => setMode(entry.id),
          },
          entry.label,
        ),
      ),
    )

    let useContent = null
    if (listState.status === 'loading' && !loadedOnce) {
      useContent = h(C.Loading, { label: t('agents.templatesLoading'), list: true })
    } else if (listState.status === 'error' && allItems.length === 0) {
      useContent = h(C.ErrorBox, { error: listState.error, onRetry: reloadList, label: t('agents.templatesFailed') })
    } else if (allItems.length === 0 && listState.status !== 'loading') {
      useContent = h(C.Empty, {
        title: t('agents.templatesEmpty'),
        hint: t('templates.emptyHint'),
        icon: 'templates',
        action: h(C.Btn, { tone: 'primary', onClick: () => setMode('manage') }, t('templates.create')),
      })
    } else {
      const selected = allItems.find((item) => item.id === selectedId) || null
      const description = selected ? localized(selected.description, language) : ''
      const declared = detailState.variables
      const filters = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 } },
        h(
          'div',
          { className: 'acc-row', style: { gap: 8, alignItems: 'center' } },
          h(
            'div',
            { className: 'acc-tabs', role: 'group', 'aria-label': t('templates.sourceFilter') },
            [
              { id: 'all', label: t('templates.filterAll'), count: allItems.length },
              { id: 'builtin', label: t('templates.filterBuiltin'), count: builtinCount },
              { id: 'user', label: t('templates.filterUser'), count: userCount },
            ].map((entry) =>
              h(
                'button',
                {
                  key: entry.id,
                  type: 'button',
                  'aria-pressed': sourceFilter === entry.id,
                  className: `acc-tab${sourceFilter === entry.id ? ' is-active' : ''}`,
                  onClick: () => setSourceFilter(entry.id),
                },
                `${entry.label} ${entry.count}`,
              ),
            ),
          ),
          h(
            'select',
            {
              id: 'acc-agents-template-category-filter',
              className: 'acc-select',
              'aria-label': t('templates.category'),
              value: categoryFilter,
              onChange: (event) => setCategoryFilter(event.target.value),
              style: { padding: '2px 8px', fontSize: 12, minWidth: 0, flex: '1 1 120px', maxWidth: 200 },
            },
            h('option', { value: '' }, t('templates.allCategories')),
            categoryIds.map((id) => h('option', { key: id, value: id }, t(`templates.category.${id}`))),
          ),
        ),
        h(
          'div',
          { className: 'acc-row', style: { gap: 8 } },
          h('input', {
            id: 'acc-agents-template-search',
            className: 'acc-input acc-grow',
            type: 'search',
            value: search,
            placeholder: t('templates.searchPlaceholder'),
            'aria-label': t('templates.search'),
            onChange: (event) => setSearch(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Escape') setSearch('') },
          }),
          h('span', { style: { fontSize: 11, color: V.secondary } }, `${filteredItems.length} / ${allItems.length}`),
        ),
      )
      const selectField = filteredItems.length === 0
        ? h(C.Empty, {
            title: t('templates.empty'),
            hint: t('templates.emptyHint'),
            icon: 'inbox',
            action: h(C.Btn, { tone: 'ghost', onClick: () => { setSourceFilter('all'); setCategoryFilter(''); setSearch('') } }, t('templates.clearFilters')),
          })
        : h(
            'div',
            { className: 'acc-field' },
            h('label', { className: 'acc-label', htmlFor: 'acc-agents-template-select' }, t('agents.templateSelect')),
            h(
              'select',
              {
                id: 'acc-agents-template-select',
                className: 'acc-select',
                value: selectedId,
                onChange: (event) => {
                  setInsertConfirm(false)
                  setSelectedId(event.target.value)
                },
              },
              filteredItems.map((item) => h('option', { key: item.id, value: item.id }, templateTitle(item, language))),
            ),
          )
      const selectedMeta = selected === null || filteredItems.length === 0 ? null : h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 } },
        h(
          'div',
          { className: 'acc-row', style: { gap: 6 } },
          h(C.Badge, { tone: 'info' }, selected.category && TEMPLATE_CATEGORY_IDS.includes(String(selected.category)) ? t(`templates.category.${selected.category}`) : t('templates.category.agents')),
          h(C.Badge, { tone: isUserTemplate(selected) ? 'info' : 'neutral' }, isUserTemplate(selected) ? t('templates.sourceUser') : t('templates.sourceBuiltin')),
          selected.target ? h(C.Badge, { tone: 'neutral' }, `${t('templates.targetShort')} ${String(selected.target)}`) : null,
          h('span', { className: 'acc-grow' }),
          h('span', { style: { fontSize: 11, color: V.secondary } }, ACC.l10n.bytes(selected.bytes, t)),
        ),
        description ? h('div', { style: { fontSize: 12, color: V.secondary } }, description) : null,
        isUserTemplate(selected) ? h(C.Notice, { tone: 'info' }, t('templates.userManageHint')) : null,
      )
      const varsView = declared.length > 0
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            declared.map((variable) => {
              if (variable === null || typeof variable !== 'object' || typeof variable.name !== 'string') return null
              const name = variable.name
              const label = localized(variable.label, language) || name
              const inputId = `acc-agents-template-var-${name}`
              return h(
                'div',
                { key: name, className: 'acc-field' },
                h('label', { className: 'acc-label', htmlFor: inputId }, variable.required === true ? `${label} *` : label),
                h('input', {
                  id: inputId,
                  type: 'text',
                  className: 'acc-input',
                  value: typeof values[name] === 'string' ? values[name] : '',
                  placeholder: String(variable.example || variable.default || ''),
                  'aria-label': label,
                  spellCheck: 'false',
                  onChange: (event) => {
                    setInsertConfirm(false)
                    setValues((previous) => ({ ...previous, [name]: event.target.value }))
                  },
                }),
              )
            }),
          )
        : detailState.status === 'error'
          ? h(C.ErrorBox, { error: detailState.error, label: t('agents.templatesFailed'), onRetry: reloadList })
          : null
      const previewView = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 } },
        activePreview.status === 'loading'
          ? h('div', { style: { fontSize: 12, color: V.secondary } }, t('agents.templatePreviewing'))
          : activePreview.status === 'error'
            ? h(C.Notice, { tone: 'danger' }, t('agents.templatePreviewFailed'))
            : activePreview.status === 'ready'
              ? h(C.Code, { text: activePreview.text })
              : null,
        activePreview.status === 'ready' && activePreview.missing.length > 0
          ? h(C.Notice, { tone: 'warn' }, t('agents.templateMissing', { names: activePreview.missing.join(', ') }))
          : null,
      )
      const insertPanel = insertConfirm
        ? h(
            C.Notice,
            { tone: 'warn' },
            h('div', null, t('templates.insertDirtyWarning')),
            h(
              'div',
              { className: 'acc-row', style: { gap: 6, marginTop: 4 } },
              h(
                C.Btn,
                {
                  tone: 'danger',
                  onClick: () => {
                    setInsertConfirm(false)
                    if (activePreview.status === 'ready') props.onInsert(activePreview.text)
                  },
                },
                t('templates.insertConfirmReplace'),
              ),
              h(C.Btn, { onClick: () => setInsertConfirm(false) }, t('common.cancel')),
            ),
          )
        : null
      const writeFlow = selected !== null && activePreview.status === 'ready' && detailState.status === 'ready'
        ? h(TemplateWriteFlow, {
            key: selected.id,
            t,
            templateId: selected.id,
            templateTarget: typeof selected.target === 'string' ? selected.target : '',
            docPath,
            provided: nonEmptyValues(values),
            valuesKey,
            blockingMissing,
            dirty: props.dirty === true,
            onApplied: props.onApplied,
          })
        : null
      useContent = h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        filters,
        listState.problem !== null
          ? h(
              C.Notice,
              { tone: 'warn' },
              h('div', null, t('templates.problem')),
              h('div', null, ACC.l10n.host('templates.problemGeneric', listState.problem) || t('templates.problemGeneric')),
              ACC.l10n.raw(t('templates.rawHostText'), listState.problem),
            )
          : null,
        listState.status === 'error' && listState.error !== undefined
          ? h(C.Notice, { tone: 'warn' }, t('agents.templatesFailed'))
          : null,
        selectField,
        selectedMeta,
        language === 'en' && selected !== null ? h(C.Notice, { tone: 'info' }, t('agents.templateBodyLanguageNote')) : null,
        varsView,
        previewView,
        insertPanel,
        writeFlow,
      )
    }

    const insertReady = activePreview.status === 'ready' && blockingMissing.length === 0
    const footer = mode === 'use'
      ? h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { onClick: props.onClose }, t('common.cancel')),
          h(
            C.Btn,
            {
              tone: 'primary',
              disabled: !insertReady,
              title: insertReady ? t('agents.templateInsertHint') : t('agents.templateMissingRule'),
              onClick: () => {
                if (!insertReady) return
                if (props.dirty === true) {
                  setInsertConfirm(true)
                  return
                }
                props.onInsert(activePreview.text)
              },
            },
            t('agents.templateInsert'),
          ),
        )
      : h('div', { className: 'acc-row', style: { justifyContent: 'flex-end' } }, h(C.Btn, { onClick: props.onClose }, t('common.close')))

    return h(
      C.Modal,
      { title: t('agents.templatesTitle'), onClose: props.onClose, footer },
      h(
        'div',
        { style: { display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 } },
        modeTabs,
        h(TemplateManagePanel, {
          active: mode === 'manage',
          t,
          language,
          items: allItems,
          categories: categoryIds,
          listStatus: listState.status,
          loadedOnce,
          listError: listState.error,
          onReload: reloadList,
          onSelectionRemoved: (id) => setSelectedId((previous) => (previous === id ? '' : previous)),
        }),
        mode === 'use' ? useContent : null,
      ),
    )
  }

  /** @param {{ t: Function }} props */
  function AgentsPage(props) {
    const t = props.t
    const [reloadKey, setReloadKey] = ACC.useState(0)
    const [selectedPath, setSelectedPath] = ACC.useState('')
    const [dirty, setDirty] = ACC.useState(false)
    const [busy, setBusy] = ACC.useState('')
    const [notice, setNotice] = ACC.useState(null)
    const [error, setError] = ACC.useState(null)
    const [conflict, setConflict] = ACC.useState(false)
    const [saveConfirm, setSaveConfirm] = ACC.useState(null)
    const [editDiff, setEditDiff] = ACC.useState(null)
    const [pendingSwitch, setPendingSwitch] = ACC.useState(null)
    const [templatesOpen, setTemplatesOpen] = ACC.useState(false)
    const [backupsOpen, setBackupsOpen] = ACC.useState(false)
    const [backupsView, setBackupsView] = ACC.useState(null)
    const [backupsDiff, setBackupsDiff] = ACC.useState(null)
    const [validationKey, setValidationKey] = ACC.useState(0)
    const editorRef = ACC.useRef(null)
    /** Text/hash of the content currently confirmed on disk for the editor. */
    const baselineRef = ACC.useRef({ path: '', text: '', hash: '' })
    const ownWriteRef = ACC.useRef(null)
    const saveRequestRef = ACC.useRef(0)
    const backupDiffSeqRef = ACC.useRef(0)
    const conflictDiffSeqRef = ACC.useRef(0)

    const chain = ACC.useAsync((context) => ACC.api('agents.files', { limit: 200 }, context), [reloadKey])
    const chainData = chain.data === undefined ? null : chain.data
    const items = chainData && Array.isArray(chainData.items) ? chainData.items : []
    const readable = items.filter((item) => item.available === true && item.deduped !== true && item.editable !== false)

    ACC.useEffect(() => {
      if (readable.length === 0) {
        if (selectedPath !== '') setSelectedPath('')
        return
      }
      if (readable.some((item) => item.path === selectedPath)) return
      setSelectedPath(readable[0].path)
      setDirty(false)
    }, [chainData, selectedPath])

    ACC.useEffect(() => {
      if (!dirty) return undefined
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
      const handler = (event) => {
        event.preventDefault()
        event.returnValue = ''
      }
      window.addEventListener('beforeunload', handler)
      return () => window.removeEventListener('beforeunload', handler)
    }, [dirty])

    const doc = ACC.useAsync(
      async (context) => {
        if (selectedPath === '') return null
        return ACC.api('agents.read', { path: selectedPath }, context)
      },
      [selectedPath, reloadKey],
    )
    const docData = doc.data && doc.data.path === selectedPath ? doc.data : null

    const report = ACC.useAsync(
      async (context) => {
        const path = selectedPath
        const params = path === '' ? {} : { path }
        const data = await ACC.api('agents.validate', params, context)
        return { path, data }
      },
      [selectedPath, reloadKey, validationKey],
    )
    const reportData = report.data && report.data.path === selectedPath ? report.data.data : null

    const backups = ACC.useAsync(
      async (context) => {
        const path = selectedPath
        if (path === '') return null
        const data = await ACC.api('agents.backups', { path }, context)
        return { path, data }
      },
      [selectedPath, reloadKey],
    )
    const backupsData = backups.data && backups.data.path === selectedPath ? backups.data.data : null

    // Keep the editor's confirmed baseline in step with the read document. A
    // save/restore already updated the baseline itself, so a read that arrived
    // for that same hash must not overwrite newer typing or remount the editor.
    ACC.useEffect(() => {
      if (docData === null) return
      if (busy === 'save' || busy === 'restore') return
      const baseline = baselineRef.current
      if (baseline.path === docData.path && baseline.hash === docData.hash) {
        ownWriteRef.current = null
        return
      }
      const own = ownWriteRef.current
      // A read that was already in flight before our own save/restore landed
      // still carries the previous hash; it must not undo the confirmed buffer.
      // Any other hash is genuinely newer (for example an external edit after
      // the save) and must be adopted.
      if (own !== null && own.path === docData.path && own.hash === baseline.hash) {
        if (own.previousHash !== undefined && docData.hash === own.previousHash) return
        ownWriteRef.current = null
      }
      baselineRef.current = { path: docData.path, text: docData.text, hash: docData.hash }
      if (editorRef.current !== null) editorRef.current.value = docData.text
      setDirty(false)
    }, [docData, busy])

    const reloadAll = ACC.useCallback(() => {
      setReloadKey((value) => value + 1)
      setValidationKey((value) => value + 1)
    }, [])

    const reloadDocument = ACC.useCallback(() => {
      saveRequestRef.current += 1
      conflictDiffSeqRef.current += 1
      ownWriteRef.current = null
      setSaveConfirm(null)
      setEditDiff(null)
      setConflict(false)
      setError(null)
      setNotice(null)
      setDirty(false)
      setReloadKey((value) => value + 1)
      setValidationKey((value) => value + 1)
    }, [])

    function baselineText() {
      const baseline = baselineRef.current
      if (baseline.path === selectedPath) return baseline.text
      return docData === null ? '' : docData.text
    }

    function updateDirtyFromElement() {
      if (editorRef.current === null) return
      setDirty(editorRef.current.value !== baselineText())
    }

    function onEditorChange(event) {
      if (docData === null) return
      setDirty(event.target.value !== baselineText())
    }

    function onTabKey(event) {
      if (event.key !== 'Tab') return
      event.preventDefault()
      const element = event.currentTarget
      const start = element.selectionStart
      const end = element.selectionEnd
      let applied = false
      try {
        if (typeof document.execCommand === 'function') {
          element.setSelectionRange(start, end)
          applied = document.execCommand('insertText', false, '  ')
        }
      } catch {
        applied = false
      }
      if (!applied) {
        const next = `${element.value.slice(0, start)}  ${element.value.slice(end)}`
        element.value = next
        element.setSelectionRange(start + 2, start + 2)
      }
      if (docData !== null) setDirty(element.value !== baselineText())
    }

    function applySwitch(path) {
      saveRequestRef.current += 1
      backupDiffSeqRef.current += 1
      conflictDiffSeqRef.current += 1
      setSelectedPath(path)
      baselineRef.current = { path: '', text: '', hash: '' }
      ownWriteRef.current = null
      setDirty(false)
      setConflict(false)
      setNotice(null)
      setError(null)
      setSaveConfirm(null)
      setEditDiff(null)
      setPendingSwitch(null)
    }

    function onSelectFile(path) {
      if (path === selectedPath) return
      if (dirty) {
        setPendingSwitch(path)
        return
      }
      applySwitch(path)
    }

    function confirmSwitch() {
      if (pendingSwitch === null) return
      applySwitch(pendingSwitch)
    }

    /** Open the save confirmation and compute the on-disk diff for a snapshot. */
    async function requestSave() {
      if (docData === null || editorRef.current === null || busy === 'save' || busy === 'restore') return
      const content = editorRef.current.value
      const requestId = saveRequestRef.current + 1
      saveRequestRef.current = requestId
      const snapshot = {
        requestId,
        metadata: docData,
        path: docData.path,
        hash: docData.hash,
        content,
        status: 'loading',
        text: '',
        added: undefined,
        removed: undefined,
        truncated: false,
        exact: undefined,
      }
      setSaveConfirm(snapshot)
      try {
        const result = await ACC.api('agents.diff', { path: snapshot.path, content: snapshot.content })
        if (requestId !== saveRequestRef.current) return
        const stats = result && result.stats && typeof result.stats === 'object' ? result.stats : {}
        setSaveConfirm({
          ...snapshot,
          status: 'ready',
          text: String(result.diff || ''),
          added: result.added !== undefined ? result.added : stats.added,
          removed: result.removed !== undefined ? result.removed : stats.removed,
          nextBytes: typeof result.nextBytes === 'number' ? result.nextBytes : undefined,
          truncated: result.truncated === true,
          exact: result.exact === true ? true : result.exact === false ? false : undefined,
        })
      } catch (failure) {
        if (requestId !== saveRequestRef.current) return
        setSaveConfirm({ ...snapshot, status: 'error', error: failure, text: '' })
      }
    }

    function closeSaveConfirm() {
      if (busy === 'save') return
      saveRequestRef.current += 1
      setSaveConfirm(null)
    }

    async function doSave(force, snapshot) {
      if (docData === null || editorRef.current === null) return
      if (busy === 'save' || busy === 'restore') return
      const target = snapshot !== null && snapshot !== undefined && snapshot.path === docData.path ? snapshot : null
      const path = target !== null ? target.path : docData.path
      const content = target !== null ? target.content : editorRef.current.value
      const expectedHash = target !== null ? target.hash : docData.hash
      if (force !== true) {
        if (target === null || path !== selectedPath) {
          setSaveConfirm(null)
          return
        }
        if (editorRef.current.value !== content) {
          // The buffer changed after the diff was shown: never write content
          // the operator did not confirm. Recompute the diff instead.
          setSaveConfirm(null)
          await requestSave()
          return
        }
      }
      setBusy('save')
      setConflict(false)
      setError(null)
      setNotice(null)
      try {
        const saved = await ACC.api('agents.save', {
          path,
          content,
          expectedHash,
          ...(force ? { force: true } : {}),
        })
        baselineRef.current = { path, text: content, hash: String(saved.hash ?? '') }
        ownWriteRef.current = { path, hash: String(saved.hash ?? ''), previousHash: docData.hash }
        const editorValue = editorRef.current !== null ? editorRef.current.value : content
        setDirty(editorValue !== content)
        setSaveConfirm(null)
        setNotice(force ? t('agents.forceSavedOk', { name: String(saved.backup.name) }) : t('agents.savedOk', { name: String(saved.backup.name) }))
        reloadAll()
      } catch (failure) {
        if (failure && failure.code === 'conflict') {
          setSaveConfirm(null)
          setConflict(true)
        } else {
          setSaveConfirm(null)
          setError(saveErrorMessage(t, failure))
        }
      } finally {
        setBusy('')
      }
    }

    async function showConflictDiff() {
      if (docData === null || editorRef.current === null) return
      const seq = conflictDiffSeqRef.current + 1
      conflictDiffSeqRef.current = seq
      const path = docData.path
      const content = editorRef.current.value
      setBusy('diff')
      try {
        const result = await ACC.api('agents.diff', { path, content })
        if (seq !== conflictDiffSeqRef.current || path !== selectedPath) return
        setEditDiff({
          title: t('agents.diffTitle'),
          text: String(result.diff || ''),
          truncated: result.truncated === true,
          exact: result.exact === true ? true : result.exact === false ? false : undefined,
          error: false,
        })
      } catch (failure) {
        if (seq !== conflictDiffSeqRef.current || path !== selectedPath) return
        setEditDiff({ title: t('agents.diffTitle'), error: true })
      } finally {
        if (seq === conflictDiffSeqRef.current) setBusy('')
      }
    }

    function openBackups() {
      backupDiffSeqRef.current += 1
      setBackupsOpen(true)
      setBackupsView(null)
      setBackupsDiff(null)
      backups.reload()
    }

    function closeBackups() {
      backupDiffSeqRef.current += 1
      setBackupsOpen(false)
      setBackupsView(null)
      setBackupsDiff(null)
    }

    async function showBackupDiff(backup) {
      if (docData === null) return
      const seq = backupDiffSeqRef.current + 1
      backupDiffSeqRef.current = seq
      const path = docData.path
      setBackupsView({ kind: 'diff', name: String(backup.name) })
      setBackupsDiff({ status: 'loading' })
      try {
        const result = await ACC.api('agents.diff', { path, from: String(backup.name) })
        if (seq !== backupDiffSeqRef.current) return
        const stats = result && result.stats && typeof result.stats === 'object' ? result.stats : {}
        setBackupsDiff({
          status: 'ready',
          text: String(result.diff || ''),
          added: result.added !== undefined ? result.added : stats.added,
          removed: result.removed !== undefined ? result.removed : stats.removed,
          truncated: result.truncated === true,
          exact: result.exact === true ? true : result.exact === false ? false : undefined,
        })
      } catch (failure) {
        if (seq !== backupDiffSeqRef.current) return
        setBackupsDiff({ status: 'error', error: failure })
      }
    }

    async function confirmRestore() {
      if (docData === null || backupsView === null || backupsView.kind !== 'restore' || busy === 'restore') return
      const target = backupsView.backup
      const path = docData.path
      setBusy('restore')
      setError(null)
      setNotice(null)
      try {
        const result = await ACC.api('agents.restore', { path, name: String(target.name) })
        let latest = null
        try {
          latest = await ACC.api('agents.read', { path })
        } catch {
          latest = null
        }
        if (latest !== null && latest !== undefined && latest.path === path) {
          baselineRef.current = { path, text: String(latest.text ?? ''), hash: String(latest.hash ?? '') }
          ownWriteRef.current = { path, hash: String(latest.hash ?? ''), previousHash: docData.hash }
          if (editorRef.current !== null) editorRef.current.value = String(latest.text ?? '')
        }
        setNotice(t('agents.restoredOk', { name: String(target.name), backup: String(result.backup.name) }))
        closeBackups()
        setDirty(false)
        reloadAll()
      } catch (failure) {
        closeBackups()
        if (failure && failure.code === 'conflict') setConflict(true)
        else setError(t('agents.actionFailed'))
      } finally {
        setBusy('')
      }
    }

    async function toggleIgnore(issue) {
      if (docData === null) return
      setBusy('ignore')
      try {
        await ACC.api('agents.ignored', {
          path: issue.file || docData.path,
          fingerprint: String(issue.fingerprint),
          ...(issue.ignored ? { remove: true } : {}),
        })
        setValidationKey((value) => value + 1)
      } catch {
        setError(t('agents.actionFailed'))
      } finally {
        setBusy('')
      }
    }

    function insertTemplate(text) {
      if (docData === null || editorRef.current === null) return
      editorRef.current.value = text
      updateDirtyFromElement()
      setTemplatesOpen(false)
      setNotice(null)
      setError(null)
      setConflict(false)
    }

    function handleTemplateApplied() {
      // The template wrote the currently open file: reuse the existing reload
      // path so the editor adopts the new disk content and draft state.
      reloadDocument()
    }

    function gotoLine(line) {
      const element = editorRef.current
      if (element === null || typeof line !== 'number' || line < 1) return
      const lines = element.value.split('\n')
      let offset = 0
      for (let index = 0; index < Math.min(line - 1, lines.length); index += 1) offset += lines[index].length + 1
      element.focus()
      element.setSelectionRange(offset, offset + (lines[line - 1] === undefined ? 0 : lines[line - 1].length))
      element.scrollTop = Math.max(0, (line - 1) * 18 - 60)
    }

    if (chain.status === 'loading' && chainData === null) return h(C.Loading, { label: t('common.loading') })
    if (chain.status === 'error' && chainData === null) {
      return h(C.ErrorBox, { error: chain.error, onRetry: chain.reload, label: t('agents.loadFailed') })
    }
    if (chainData === null || readable.length === 0) {
      return h(
        'div',
        { style: PAGE_STYLE },
        h(C.Empty, { title: t('agents.noFile'), hint: t('agents.noFileHint'), icon: 'inbox', action: h(C.Btn, { onClick: chain.reload, icon: 'retry' }, t('common.refresh')) }),
        items.length > 0
          ? h(C.Table, {
              columns: [
                { key: 'displayPath', label: t('agents.file'), render: (row) => h('span', { className: 'acc-mono', style: { fontSize: 11 } }, String(row.displayPath || '')) },
                { key: 'source', label: t('agents.source'), render: (row) => sourceLabel(t, row.source) },
                {
                  key: 'reason',
                  label: t('agents.reason'),
                  render: (row) => {
                    const reason = hostReason(t, row.reason)
                    return reason === null
                      ? h('span', { className: 'acc-muted', style: { fontSize: 11 } }, '—')
                      : h('div', { className: 'acc-muted', style: { fontSize: 11 } }, reason)
                  },
                },
              ],
              rows: items,
              rowKey: 'path',
            })
          : null,
      )
    }

    return h(
      'div',
      { style: PAGE_STYLE },
      h(EditorToolbar, {
        t,
        items,
        selectedPath,
        dirty,
        busy,
        onSelectFile,
        onSave: requestSave,
        onOpenTemplates: () => setTemplatesOpen(true),
        onOpenBackups: openBackups,
      }),
      doc.status === 'error'
        ? h(C.ErrorBox, { error: doc.error, onRetry: doc.reload, label: t('agents.readFailed') })
        : docData === null
          ? h(C.Loading, { label: t('common.loading') })
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 } },
              h(EditorPane, {
                doc: docData,
                t,
                dirty,
                busy,
                conflict,
                notice,
                error,
                onSave: requestSave,
                onForce: () => doSave(true),
                onReloadDisk: reloadDocument,
                onViewDiff: showConflictDiff,
                onClearConflict: () => setConflict(false),
                editorRef,
                onEditorChange,
                onTabKey,
              }),
              report.status === 'error'
                ? h(C.ErrorBox, { error: report.error, onRetry: report.reload, label: t('agents.validateUnavailable') })
                : report.status === 'loading' && reportData === null
                  ? h('div', { style: { fontSize: 12, color: V.secondary }, role: 'status' }, t('agents.validating'))
                  : reportData !== null
                    ? h(ValidationStatus, {
                        report: reportData,
                        t,
                        bytes: typeof docData.bytes === 'number' ? docData.bytes : undefined,
                        busy: busy === 'ignore',
                        onGoto: gotoLine,
                        onToggleIgnore: toggleIgnore,
                      })
                    : null,
            ),
      h(ScopeDisclosure, { chain: chainData, t, hasDoc: docData !== null }),
      saveConfirm !== null
        ? h(SaveConfirm, {
            metadata: saveConfirm.metadata,
            diff: saveConfirm.status === 'loading'
              ? { status: 'loading' }
              : saveConfirm.status === 'error'
                ? { status: 'error', error: saveConfirm.error }
                : {
                    status: 'ready',
                    text: saveConfirm.text,
                    added: saveConfirm.added,
                    removed: saveConfirm.removed,
                    nextBytes: saveConfirm.nextBytes,
                    truncated: saveConfirm.truncated === true,
                    exact: saveConfirm.exact,
                  },
            t,
            busy: busy === 'save',
            onClose: closeSaveConfirm,
            onConfirm: () => doSave(false, saveConfirm),
          })
        : null,
      editDiff !== null
        ? h(DiffModal, {
            title: editDiff.title,
            text: editDiff.text,
            error: editDiff.error === true,
            truncated: editDiff.truncated === true,
            exact: editDiff.exact,
            onClose: () => setEditDiff(null),
            t,
          })
        : null,
      templatesOpen && docData !== null
        ? h(TemplatesModal, {
            t,
            docPath: docData.path,
            dirty,
            onClose: () => setTemplatesOpen(false),
            onInsert: insertTemplate,
            onApplied: handleTemplateApplied,
          })
        : null,
      backupsOpen
        ? h(BackupsModal, {
            t,
            status: backups.status,
            error: backups.error,
            list: backupsData,
            busy: busy === 'restore',
            dirty,
            view: backupsView,
            diff: backupsDiff,
            onClose: () => {
              if (busy !== 'restore') closeBackups()
            },
            onBackToList: () => {
              backupDiffSeqRef.current += 1
              setBackupsView(null)
              setBackupsDiff(null)
            },
            onRestore: (backup) => {
              backupDiffSeqRef.current += 1
              setBackupsView({ kind: 'restore', backup })
            },
            onConfirmRestore: confirmRestore,
            onCancelRestore: () => setBackupsView(null),
            onDiff: showBackupDiff,
            onRefresh: backups.reload,
          })
        : null,
      pendingSwitch !== null
        ? h(
            C.Modal,
            {
              title: t('agents.switchTitle'),
              tone: 'warning',
              onClose: () => setPendingSwitch(null),
              footer: h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'flex-end' } },
                h(C.Btn, { onClick: () => setPendingSwitch(null) }, t('common.cancel')),
                h(C.Btn, { tone: 'danger', onClick: confirmSwitch }, t('agents.switchConfirm')),
              ),
            },
            h('div', null, t('agents.switchBody')),
          )
        : null,
    )
  }

  ACC.registerPage({
    id: 'agents',
    titleKey: 'nav.agents',
    descriptionKey: 'nav.desc.agents',
    order: 20,
    group: 'edit',
    render: (props) => h(AgentsPage, props),
  })
})()
