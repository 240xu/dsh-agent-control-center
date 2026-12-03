/* Templates page — category/search list, source + rendered dual view, variable
 * form with inline missing-field highlighting, line-level diff before applying
 * through module A's save pipeline, and user-template CRUD (create / edit /
 * import / export / delete) limited to the plugin's own directory.
 *
 * Layout note: the host settings column is ~360px wide, so the list is a vertical
 * record list and the diff is rendered line by line (never a wide table). */
(function templatesPage() {
  const CATEGORY_IDS = ['agents', 'convention', 'persona', 'tooling', 'diagnostics']
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px' }
  const CLAMP_STYLE = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }
  const DIFF_ADD_BG = 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 14%, transparent)'
  const DIFF_DEL_BG = 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #ec1313) 14%, transparent)'
  const DIFF_HUNK_BG = 'var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06))'
  const RAW_HOST_LABEL_KEY = 'templates.rawHostText'

  /** @returns {'zh' | 'en'} the language the host document declares */
  function currentLang() {
    const lang = String(document.documentElement.lang || 'zh').toLowerCase()
    return lang.startsWith('en') ? 'en' : 'zh'
  }

  /** @param {any} value @returns {string} */
  function localized(value) {
    if (value === null || value === undefined) return ''
    if (typeof value === 'string') return value
    const lang = currentLang()
    return String(value[lang] || value.zh || value.en || '')
  }

  /** @param {string} content @returns {string[]} */
  function placeholdersOf(content) {
    const out = []
    const pattern = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,39})\s*\}\}/g
    let match = pattern.exec(String(content || ''))
    while (match !== null) {
      if (!out.includes(match[1])) out.push(match[1])
      match = pattern.exec(String(content || ''))
    }
    return out
  }

  /** Download helper with URL cleanup on unmount. */
  function useDownload() {
    const timers = ACC.useRef([])
    ACC.useEffect(() => () => {
      for (const timer of timers.current) clearTimeout(timer)
      timers.current = []
    }, [])
    return ACC.useCallback((input) => {
      const blob = new Blob([input.text], { type: input.mime })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = input.filename
      anchor.click()
      const timer = setTimeout(() => URL.revokeObjectURL(url), 1000)
      timers.current.push(timer)
    }, [])
  }

  /** Inline copy feedback (the host has no toast service). */
  function CopyButton(props) {
    const [state, setState] = ACC.useState('idle')
    const copy = ACC.useCallback(() => {
      const text = String(props.text || '')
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
    const label = state === 'done' ? props.t('templates.copied') : state === 'failed' ? props.t('templates.copyFailed') : props.label || props.t('templates.copy')
    return h(C.Btn, { tone: 'ghost', onClick: copy, title: label, style: { padding: '0 6px' } }, label)
  }

  /** @param {{ category: string, t: Function }} props */
  function CategoryBadge(props) {
    return h(C.Badge, { tone: 'info' }, props.t(`templates.category.${props.category}`))
  }

  /** @param {{ source: string, t: Function }} props */
  function SourceBadge(props) {
    return h(C.Badge, { tone: props.source === 'builtin' ? 'neutral' : 'success' }, props.t(props.source === 'builtin' ? 'templates.sourceBuiltin' : 'templates.sourceUser'))
  }

  /**
   * Line-level unified-diff renderer: `+`, `-`, `@@` and context lines keep
   * their own colour and a `+`/`-` gutter, so a narrow column stays readable.
   * @param {{ text: string, t: Function, label?: string }} props
   */
  function DiffLines(props) {
    const text = String(props.text || '')
    const lines = text.split('\n')
    const visible = lines.length > 400 ? lines.slice(0, 400) : lines
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', border: '.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))', borderRadius: 'var(--dsw-radius-sm, 8px)', overflow: 'hidden' } },
      visible.map((line, index) => {
        const kind = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'context'
        const background = kind === 'add' ? DIFF_ADD_BG : kind === 'del' ? DIFF_DEL_BG : kind === 'hunk' ? DIFF_HUNK_BG : 'transparent'
        const color = kind === 'add' ? 'var(--dsw-alias-state-success-primary, #22c55e)' : kind === 'del' ? 'var(--dsw-alias-state-error-primary, #ec1313)' : 'inherit'
        const gutter = kind === 'add' ? '+' : kind === 'del' ? '-' : kind === 'hunk' ? '@' : ' '
        return h(
          'div',
          {
            key: String(index),
            style: {
              display: 'flex',
              gap: '6px',
              minWidth: 0,
              padding: '0 8px',
              background,
              fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
              fontSize: '11px',
              lineHeight: '17px',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            },
          },
          h('span', { 'aria-hidden': 'true', style: { flex: '0 0 8px', color } }, gutter),
          h('span', { style: { minWidth: 0, color: kind === 'context' ? 'inherit' : color } }, line.length === 0 ? ' ' : line),
        )
      }),
      lines.length > visible.length
        ? h('div', { className: 'acc-muted', style: { padding: '4px 8px', fontSize: '11px' } }, props.t('templates.diffClipped', { shown: visible.length, total: lines.length }))
        : null,
    )
  }

  /** One row of the variable form; missing required values are marked inline. */
  function VariableField(props) {
    const { item, value, onChange, t } = props
    const missing = item.auto !== true && (typeof value !== 'string' || value.length === 0)
    return h(
      'div',
      { className: 'acc-field' },
      h(
        'label',
        { className: 'acc-label', htmlFor: `acc-var-${item.name}`, style: { display: 'flex', alignItems: 'center', gap: '6px' } },
        h('span', { className: 'acc-mono' }, `{{${item.name}}}`),
        item.auto === true ? h(C.Badge, { tone: 'neutral' }, t('templates.varAuto')) : null,
        item.declared === false ? h(C.Badge, { tone: 'warn', title: t('templates.varMissingHint') }, t('templates.varMissing')) : null,
      ),
      item.auto === true
        ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('templates.varAutoHint'))
        : h('input', {
            id: `acc-var-${item.name}`,
            className: 'acc-input acc-mono',
            type: 'text',
            value: typeof value === 'string' ? value : '',
            placeholder: t('templates.varPlaceholder'),
            'aria-invalid': missing ? 'true' : undefined,
            onChange: (event) => onChange(item.name, event.target.value),
          }),
      missing ? h('span', { style: { fontSize: '11px', color: 'var(--acc-danger-text, #b42318)' } }, t('templates.varRequired')) : null,
    )
  }

  /**
   * Detail pane for one template: variable form, source/rendered tabs, and the
   * diff → confirm → apply flow.
   * @param {{ id: string, t: Function, onClose: Function, onChanged: Function }} props
   */
  function TemplateDetail(props) {
    const { id, t } = props
    const detail = ACC.useAsync((context) => ACC.api('templates.get', { id }, context), [id])
    const [vars, setVars] = ACC.useState({})
    const [tab, setTab] = ACC.useState('source')
    const [rendered, setRendered] = ACC.useState(null)
    const [renderError, setRenderError] = ACC.useState(null)
    const [rendering, setRendering] = ACC.useState(false)
    const [applyOpen, setApplyOpen] = ACC.useState(false)
    const [pathValue, setPathValue] = ACC.useState('')
    const [preview, setPreview] = ACC.useState(null)
    const [previewError, setPreviewError] = ACC.useState(null)
    const [previewing, setPreviewing] = ACC.useState(false)
    const [applying, setApplying] = ACC.useState(false)
    const [applied, setApplied] = ACC.useState(null)

    ACC.useEffect(() => {
      setVars({})
      setRendered(null)
      setRenderError(null)
      setTab('source')
      setApplyOpen(false)
      setPreview(null)
      setPreviewError(null)
      setApplied(null)
    }, [id])

    const data = detail.status === 'ready' ? detail.data : null
    const placeholders = data && Array.isArray(data.placeholders) ? data.placeholders : []

    const initialValues = ACC.useMemo(() => {
      const out = {}
      const declared = data && Array.isArray(data.variables) ? data.variables : []
      for (const variable of declared) {
        if (typeof variable.default === 'string') out[variable.name] = variable.default
      }
      return out
    }, [data])

    ACC.useEffect(() => {
      setVars(initialValues)
    }, [initialValues])

    const runRender = ACC.useCallback(async () => {
      setRendering(true)
      setRenderError(null)
      try {
        const result = await ACC.api('templates.render', { id, variables: vars })
        setRendered(result)
        setTab('rendered')
      } catch (error) {
        setRenderError(error)
      } finally {
        setRendering(false)
      }
    }, [id, vars])

    const openApply = ACC.useCallback(() => {
      const target = data && typeof data.target === 'string' && data.target.length > 0 ? data.target : 'AGENTS.md'
      setPathValue(target)
      setPreview(null)
      setPreviewError(null)
      setApplied(null)
      setApplyOpen(true)
    }, [data])

    const runPreview = ACC.useCallback(async () => {
      setPreviewing(true)
      setPreviewError(null)
      try {
        const result = await ACC.api('templates.preview', { id, path: pathValue, variables: vars })
        setPreview(result)
      } catch (error) {
        setPreviewError(error)
        setPreview(null)
      } finally {
        setPreviewing(false)
      }
    }, [id, pathValue, vars])

    const runApply = ACC.useCallback(async () => {
      if (preview === null) return
      setApplying(true)
      setPreviewError(null)
      try {
        const result = await ACC.api('templates.apply', {
          id,
          path: pathValue,
          variables: vars,
          expectedHash: preview.currentHash,
        })
        setApplied(result)
        if (result && result.available !== false) {
          const refreshed = await ACC.api('templates.preview', { id, path: pathValue, variables: vars })
          setPreview(refreshed)
          props.onChanged()
        }
      } catch (error) {
        setPreviewError(error)
      } finally {
        setApplying(false)
      }
    }, [id, pathValue, vars, preview, props.onChanged])

    if (detail.status === 'loading') return h(C.Loading, { label: t('common.loading') })
    if (detail.status === 'error') return h(C.ErrorBox, { error: detail.error, onRetry: detail.reload, label: t('templates.failed') })

    const missing = rendered && Array.isArray(rendered.missing) ? rendered.missing : (data && data.preview && Array.isArray(data.preview.missing) ? data.preview.missing : [])
    const renderedText = rendered !== null ? rendered.text : (data && data.preview ? data.preview.text : '')
    const autoFilled = rendered !== null && Array.isArray(rendered.autoFilled) ? rendered.autoFilled : (data && data.preview && Array.isArray(data.preview.autoFilled) ? data.preview.autoFilled : [])
    const missingRequired = placeholders.filter((item) => item.auto !== true && (typeof vars[item.name] !== 'string' || vars[item.name].length === 0))
    const conflict = previewError !== null && String(previewError.code || '') === 'conflict'

    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        {
          title: localized(data.title),
          subtitle: localized(data.description) || `${t('templates.source')}: ${t(data.source === 'builtin' ? 'templates.sourceBuiltin' : 'templates.sourceUser')} · ${data.id}`,
          actions: h(
            'div',
            { className: 'acc-row' },
            h(C.Btn, { tone: 'primary', onClick: openApply, icon: 'check' }, t('templates.apply')),
            h(C.Btn, { tone: 'ghost', onClick: props.onClose, title: t('templates.collapseHint') }, t('templates.collapse')),
          ),
        },
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px' } },
          h(CategoryBadge, { category: data.category, t }),
          h(SourceBadge, { source: data.source, t }),
          h(C.Badge, { tone: 'neutral' }, `${t('templates.bytes')} ${ACC.fmt.bytes(data.bytes)}`),
          h(C.Badge, { tone: 'neutral' }, `${t('templates.variables')} ${placeholders.length}`),
        ),
        h(C.KeyValues, {
          items: [
            { label: 'ID', value: h('span', { className: 'acc-mono' }, data.id) },
            { label: t('templates.targetHint'), value: data.target ? h('span', { className: 'acc-mono' }, data.target) : '—' },
            { label: t('templates.vars'), value: placeholders.length > 0 ? placeholders.map((item) => item.name).join(', ') : '—' },
            { label: t('common.updatedAt'), value: data.updatedAt ? ACC.l10n.dateTime(data.updatedAt, t) : '—' },
          ],
        }),
        data.source === 'builtin' ? h(C.Notice, { tone: 'info' }, t('templates.builtinReadonly')) : null,
      ),
      placeholders.length > 0
        ? h(
            C.Card,
            { title: t('templates.varsTitle'), subtitle: t('templates.varsHint') },
            h(
              'div',
              { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: '10px' } },
              placeholders.map((item) =>
                h(VariableField, {
                  key: item.name,
                  item,
                  value: vars[item.name],
                  t,
                  onChange: (name, value) => setVars((previous) => ({ ...previous, [name]: value })),
                }),
              ),
            ),
            missing.length > 0 ? h(C.Notice, { tone: 'warn' }, `${t('templates.missingVars')}: ${missing.join(', ')}`) : null,
            autoFilled.length > 0 ? h(C.Notice, { tone: 'info' }, `${t('templates.varAuto')}: ${autoFilled.join(', ')}`) : null,
            missingRequired.length > 0 ? h(C.Notice, { tone: 'warn' }, t('templates.varRequiredCount', { count: missingRequired.length })) : null,
          )
        : null,
      h(
        C.Card,
        {
          title: t('templates.previewTitle'),
          actions: h(
            'div',
            { className: 'acc-row' },
            h(C.Btn, { onClick: runRender, disabled: rendering || missingRequired.length > 0, icon: 'check' }, rendering ? t('templates.rendering') : t('templates.render')),
            h(CopyButton, {
              text: tab === 'source' ? String(data.content || '') : String(renderedText || ''),
              t,
              label: t('templates.copyContent'),
              ariaLabel: `${t('templates.copyContent')}: ${localized(data.title)}`,
            }),
          ),
        },
        h(
          'div',
          { className: 'acc-tabs', role: 'tablist', 'aria-label': t('templates.viewLabel') },
          [
            { id: 'source', label: t('templates.sourceCode') },
            { id: 'rendered', label: t('templates.rendered') },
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
        renderError ? h(C.ErrorBox, { error: renderError, label: t('templates.failed'), onRetry: runRender }) : null,
        tab === 'source'
          ? h(C.Code, { text: String(data.content || '') })
          : renderedText.length === 0
            ? h(C.Empty, { title: t('templates.renderedEmpty'), hint: t('templates.renderedEmptyHint'), action: h(C.Btn, { onClick: runRender, disabled: missingRequired.length > 0 }, t('templates.render')) })
            : h(C.Code, { text: renderedText }),
      ),
      applyOpen
        ? h(
            C.Card,
            { title: t('templates.applyTitle'), subtitle: t('templates.applyHint', { path: pathValue.length > 0 ? pathValue : 'AGENTS.md' }) },
            h(
              'div',
              { className: 'acc-field' },
              h('label', { className: 'acc-label', htmlFor: 'acc-template-path' }, t('templates.pathLabel')),
              h('input', {
                id: 'acc-template-path',
                className: 'acc-input acc-mono',
                type: 'text',
                value: pathValue,
                placeholder: 'AGENTS.md',
                onChange: (event) => { setPathValue(event.target.value); setPreview(null) },
              }),
              h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('templates.pathHint')),
            ),
            h(
              C.Toolbar,
              null,
              h(C.Btn, { onClick: runPreview, disabled: previewing || pathValue.length === 0, icon: 'check' }, previewing ? t('templates.previewing') : t('templates.preview')),
              h(C.Btn, { tone: 'ghost', onClick: () => setApplyOpen(false) }, t('common.close')),
            ),
            previewError
              ? h(C.ErrorBox, {
                  error: previewError,
                  label: conflict ? t('templates.conflictTitle') : t('templates.previewFailed'),
                  onRetry: conflict ? runPreview : undefined,
                })
              : null,
            conflict ? h(C.Notice, { tone: 'warn' }, t('templates.conflictHint')) : null,
            preview !== null
              ? h(
                  'div',
                  { style: STACK_STYLE },
                  h(C.KeyValues, {
                    items: [
                      { label: t('common.path'), value: h('span', { className: 'acc-mono' }, preview.path) },
                      {
                        label: t('templates.addedRemoved', { added: preview.added, removed: preview.removed }),
                        value: preview.exists ? `${ACC.fmt.bytes(preview.currentBytes)} → ${ACC.fmt.bytes(preview.nextBytes)}` : t('common.unknown'),
                      },
                      { label: t('templates.diff'), value: preview.writable ? t('templates.writable') : t('templates.notWritable') },
                    ],
                  }),
                  preview.changed === false
                    ? h(C.Notice, { tone: 'success' }, t('templates.noChanges'))
                    : h(DiffLines, { text: String(preview.diff || ''), t }),
                  applied !== null
                    ? applied.available === false
                      ? h(
                          C.Notice,
                          { tone: 'warn' },
                          `${t('templates.applyBlocked')}: ${applied.code}`,
                          ACC.l10n.raw(t('templates.rawHostText'), applied.reason),
                        )
                      : h(C.Notice, { tone: 'success' }, `${t('templates.applyDone')}: ${applied.path}${applied.backup ? ` · ${t('templates.backup')}=${applied.backup.name || applied.backup}` : ''}`)
                    : null,
                  h(
                    C.Toolbar,
                    null,
                    h(
                      C.Btn,
                      {
                        tone: 'primary',
                        disabled: applying || preview.changed === false || preview.writable === false || applied !== null,
                        onClick: runApply,
                      },
                      applying ? t('templates.applying') : t('templates.confirmApplyTo', { path: pathValue }),
                    ),
                    h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('templates.applySafety')),
                  ),
                )
              : null,
          )
        : null,
    )
  }

  /** @param {{ t: Function }} props */
  function TemplatesPage(props) {
    const { t } = props
    const [category, setCategory] = ACC.useState('')
    const [searchInput, setSearchInput] = ACC.useState('')
    const [query, setQuery] = ACC.useState('')
    const [selectedId, setSelectedId] = ACC.useState(null)
    const [notice, setNotice] = ACC.useState(null)
    const [errorNotice, setErrorNotice] = ACC.useState(null)
    const [modal, setModal] = ACC.useState(null)
    const [busy, setBusy] = ACC.useState(false)

    ACC.useEffect(() => {
      const timer = setTimeout(() => setQuery(searchInput), 300)
      return () => clearTimeout(timer)
    }, [searchInput])

    const list = ACC.useAsync((context) => ACC.api('templates.list', { category, query }, context), [category, query])

    const runAction = ACC.useCallback(async (action) => {
      setBusy(true)
      setErrorNotice(null)
      try {
        const result = await action()
        setNotice(result === undefined ? null : result)
        list.reload()
        return result
      } catch (error) {
        setErrorNotice(error)
        throw error
      } finally {
        setBusy(false)
      }
    }, [list.reload])

    /** Esc leaves the detail pane while no dialog is open. */
    ACC.useEffect(() => {
      if (selectedId === null || modal !== null) return undefined
      const handler = (event) => {
        if (event.key !== 'Escape') return
        const tag = event.target && event.target.tagName ? String(event.target.tagName).toLowerCase() : ''
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return
        event.stopPropagation()
        setSelectedId(null)
      }
      document.addEventListener('keydown', handler)
      return () => document.removeEventListener('keydown', handler)
    }, [selectedId, modal])

    if (list.status === 'loading' && list.data === undefined) return h(C.Loading, { label: t('common.loading') })
    if (list.status === 'error') return h(C.ErrorBox, { error: list.error, onRetry: list.reload, label: t('templates.failed') })

    const data = list.data || { items: [], total: 0, categories: [] }
    const items = Array.isArray(data.items) ? data.items : []
    const categoryCount = (id) => {
      const entry = Array.isArray(data.categories) ? data.categories.find((categoryEntry) => categoryEntry.id === id) : undefined
      return entry ? entry.count : 0
    }
    const totalCount = Array.isArray(data.categories) ? data.categories.reduce((sum, entry) => sum + (Number(entry.count) || 0), 0) : items.length

    return h(
      'div',
      { style: PAGE_STYLE },
      h(
        C.Card,
        {
          title: t('templates.title'),
          subtitle: t('templates.subtitle'),
          actions: h(
            'div',
            { className: 'acc-row' },
            h(C.Btn, { tone: 'primary', onClick: () => setModal({ kind: 'create' }) }, t('templates.create')),
            h(C.Btn, { onClick: () => setModal({ kind: 'import' }) }, t('templates.import')),
            h(C.Btn, { tone: 'ghost', onClick: list.reload, icon: 'retry', ariaLabel: t('templates.refreshList') }, t('templates.refresh')),
          ),
        },
        h(
          'div',
          { className: 'acc-tabs', role: 'tablist', 'aria-label': t('templates.category') },
          [{ id: '', label: t('templates.allCategories'), count: totalCount }]
            .concat(CATEGORY_IDS.map((id) => ({ id, label: t(`templates.category.${id}`), count: categoryCount(id) })))
            .map((entry) =>
              h(
                'button',
                {
                  key: entry.id === '' ? 'all' : entry.id,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': category === entry.id,
                  className: `acc-tab${category === entry.id ? ' is-active' : ''}`,
                  onClick: () => setCategory(entry.id),
                },
                `${entry.label} ${entry.count}`,
              ),
            ),
        ),
        h(
          'div',
          { className: 'acc-row' },
          h('input', {
            className: 'acc-input acc-grow',
            type: 'search',
            value: searchInput,
            placeholder: t('templates.searchPlaceholder'),
            'aria-label': t('templates.search'),
            onChange: (event) => setSearchInput(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Escape') setSearchInput('') },
          }),
          h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, `${items.length} / ${data.total}`),
        ),
        data.problem
          ? h(
              C.Notice,
              { tone: 'warn' },
              `${t('templates.problem')}: ${ACC.l10n.host('templates.problemGeneric', data.problem)}`,
              ACC.l10n.raw(t('templates.rawHostText'), data.problem),
            )
          : null,
        errorNotice ? h(C.ErrorBox, { error: errorNotice, label: t('templates.failed') }) : null,
        notice ? h(C.Notice, { tone: 'success' }, String(notice)) : null,
        items.length === 0
          ? h(C.Empty, {
              title: t('templates.empty'),
              hint: t('templates.emptyHint'),
              icon: 'inbox',
              action: h(
                'div',
                { className: 'acc-row' },
                h(C.Btn, { tone: 'primary', onClick: () => setModal({ kind: 'create' }) }, t('templates.create')),
                h(C.Btn, { tone: 'ghost', onClick: () => { setCategory(''); setSearchInput('') } }, t('templates.clearFilters')),
              ),
            })
          : h(
              'div',
              { className: 'acc-list' },
              items.map((item) =>
                h(
                  'button',
                  {
                    key: item.id,
                    type: 'button',
                    className: `acc-list-item${selectedId === item.id ? ' is-selected' : ''}`,
                    'aria-selected': selectedId === item.id,
                    'aria-label': `${t('templates.openPreview')}: ${localized(item.title)}`,
                    onClick: () => setSelectedId(item.id),
                    style: { flexDirection: 'column', alignItems: 'stretch', gap: '3px' },
                  },
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px' } },
                    h('strong', { style: { minWidth: 0, ...CLAMP_STYLE } }, localized(item.title)),
                    h(CategoryBadge, { category: item.category, t }),
                    h(SourceBadge, { source: item.source, t }),
                    h('span', { className: 'acc-grow' }),
                    h('span', { className: 'acc-mono', style: { fontSize: '11px', ...CLAMP_STYLE, maxWidth: '90px' }, title: item.id }, item.id),
                  ),
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px', fontSize: '11px' } },
                    h('span', { className: 'acc-muted', style: { ...CLAMP_STYLE } }, localized(item.description) || '—'),
                    h('span', { className: 'acc-muted' }, `${ACC.fmt.bytes(item.bytes)} · ${t('templates.variables')} ${item.variableCount}`),
                    item.updatedAt ? h('span', { className: 'acc-muted' }, ACC.l10n.relTime(item.updatedAt, t)) : null,
                  ),
                ),
              ),
            ),
        h(C.Truncated, { truncated: data.truncated, total: data.total, shown: items.length, label: t('common.truncated', { shown: items.length, total: data.total }) }),
        items.length > 0 && selectedId === null ? h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t('templates.selectHint')) : null,
        items.some((item) => item.source === 'user')
          ? h(
              'div',
              { className: 'acc-row', style: { justifyContent: 'flex-end' } },
              h(C.Btn, { tone: 'ghost', onClick: () => setModal({ kind: 'import' }) }, t('templates.import')),
            )
          : null,
      ),
      selectedId === null
        ? items.length > 0
          ? h(C.Empty, {
              title: t('templates.selectTitle'),
              hint: t('templates.select'),
              icon: 'inbox',
              action: h(
                'div',
                { className: 'acc-row' },
                h(C.Btn, { onClick: () => { setCategory(''); setSearchInput(''); }, icon: 'retry' }, t('templates.selectBrowseAll')),
                h(C.Btn, { tone: 'ghost', onClick: () => setModal({ kind: 'create' }), ariaLabel: t('templates.createFirst') }, t('templates.create')),
              ),
            })
          : null
        : h(TemplateDetail, { id: selectedId, t, onClose: () => setSelectedId(null), onChanged: list.reload }),
      modal === null
        ? null
        : h(TemplateModal, {
            key: `${modal.kind}:${(modal.payload && modal.payload.id) || ''}`,
            modal,
            t,
            busy,
            onClose: () => setModal(null),
            onSubmit: async (action) => {
              const result = await runAction(action)
              setModal(null)
              if (modal.kind === 'delete' && modal.payload) {
                setSelectedId((current) => (current === modal.payload.id ? null : current))
              }
              return result
            },
          }),
    )
  }

  /**
   * One modal for create / edit / import / export / delete. Every dialog keeps
   * an explicit primary action whose label states the consequence.
   * @param {{ modal: any, t: Function, busy: boolean, onClose: Function, onSubmit: Function }} props
   */
  function TemplateModal(props) {
    const { modal, t } = props
    const kind = modal.kind
    const payload = modal.payload || {}
    const download = useDownload()
    const [form, setForm] = ACC.useState(() => ({
      id: kind === 'edit' ? payload.id : '',
      category: kind === 'edit' ? payload.category : 'agents',
      titleZh: kind === 'edit' ? localized(payload.title) : '',
      titleEn: kind === 'edit' && payload.title ? String(payload.title.en || '') : '',
      descZh: kind === 'edit' && payload.description ? String(payload.description.zh || '') : '',
      descEn: kind === 'edit' && payload.description ? String(payload.description.en || '') : '',
      target: kind === 'edit' && typeof payload.target === 'string' ? payload.target : 'AGENTS.md',
      tags: kind === 'edit' && Array.isArray(payload.tags) ? payload.tags.join(', ') : '',
      content: '',
    }))
    const [importText, setImportText] = ACC.useState('')
    const [localError, setLocalError] = ACC.useState(null)
    const [downloaded, setDownloaded] = ACC.useState(false)
    const [copyState, setCopyState] = ACC.useState('idle')

    ACC.useEffect(() => {
      if (kind !== 'edit') return undefined
      let alive = true
      ACC.api('templates.get', { id: payload.id })
        .then((detail) => {
          if (!alive) return
          setForm((previous) => ({ ...previous, content: String(detail.content || '') }))
        })
        .catch((error) => {
          if (alive) setLocalError(error)
        })
      return () => { alive = false }
    }, [kind, payload.id])

    ACC.useEffect(() => {
      if (copyState === 'idle') return undefined
      const timer = setTimeout(() => setCopyState('idle'), 1800)
      return () => clearTimeout(timer)
    }, [copyState])

    /** @param {string} field @param {string} value */
    const setField = (field, value) => setForm((previous) => ({ ...previous, [field]: value }))

    /** @param {Record<string, any>} template */
    function buildDocument(template) {
      const placeholders = placeholdersOf(template.content)
      const existing = kind === 'edit' && Array.isArray(payload.variables) ? payload.variables : []
      const variables = placeholders.map((name) => {
        const match = existing.find((variable) => variable.name === name)
        return match === undefined ? { name } : { ...match, name }
      })
      return {
        schemaVersion: 1,
        id: template.id,
        category: template.category,
        title: { zh: template.titleZh, en: template.titleEn },
        ...(template.descZh.length > 0 || template.descEn.length > 0
          ? { description: { zh: template.descZh || template.titleZh, en: template.descEn || template.titleEn } }
          : {}),
        target: template.target,
        tags: template.tags.split(',').map((tag) => tag.trim()).filter((tag) => tag.length > 0),
        variables,
        content: template.content,
      }
    }

    if (kind === 'export') {
      const text = JSON.stringify(payload.document, null, 2)
      const copy = () => {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          navigator.clipboard.writeText(text).then(() => setCopyState('done'), () => setCopyState('failed'))
          return
        }
        setCopyState('failed')
      }
      return h(
        C.Modal,
        {
          title: t('templates.exportTitle'),
          onClose: props.onClose,
          footer: h(
            'div',
            { className: 'acc-row', style: { justifyContent: 'flex-end' } },
            h(C.Btn, {
              tone: 'primary',
              onClick: () => {
                download({ filename: payload.filename || `${payload.document.id}.json`, mime: 'application/json;charset=utf-8', text })
                setDownloaded(true)
              },
            }, downloaded ? t('templates.downloaded') : t('templates.download')),
            h(C.Btn, { tone: 'ghost', onClick: copy }, copyState === 'done' ? t('templates.copied') : copyState === 'failed' ? t('templates.copyFailed') : t('templates.copy')),
            h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.close')),
          ),
        },
        h(C.Notice, { tone: 'info' }, t('templates.exportHint')),
        h(C.Code, { text }),
      )
    }

    if (kind === 'delete') {
      const deleting = props.busy
      return h(
        C.Modal,
        {
          title: t('templates.deleteTitle'),
          tone: 'warning',
          onClose: props.onClose,
          footer: h(
            'div',
            { className: 'acc-row', style: { justifyContent: 'flex-end' } },
            h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.cancel')),
            h(
              C.Btn,
              {
                tone: 'danger',
                disabled: deleting,
                onClick: async () => {
                  setLocalError(null)
                  try {
                    await props.onSubmit(async () => {
                      await ACC.api('templates.delete', { id: payload.id, confirm: true })
                      return t('templates.deleted')
                    })
                  } catch (error) {
                    setLocalError(error)
                  }
                },
              },
              deleting ? t('templates.deleting') : t('templates.deleteCta'),
            ),
          ),
        },
        h(C.Notice, { tone: 'danger' }, t('templates.deleteConfirm')),
        h('div', { className: 'acc-mono' }, payload.id),
        h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t('templates.deleteScope')),
        localError ? h(C.ErrorBox, { error: localError, label: t('templates.delete') }) : null,
      )
    }

    if (kind === 'import') {
      return h(
        C.Modal,
        {
          title: t('templates.importTitle'),
          onClose: props.onClose,
          footer: h(
            'div',
            { className: 'acc-row', style: { justifyContent: 'flex-end' } },
            h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.cancel')),
            h(
              C.Btn,
              {
                tone: 'primary',
                disabled: props.busy || importText.trim().length === 0,
                onClick: async () => {
                  setLocalError(null)
                  let document_
                  try {
                    document_ = JSON.parse(importText)
                  } catch (error) {
                    setLocalError(Object.assign(new Error(t('templates.importParseFailed')), { code: 'bad_request', hint: String(error && error.message) }))
                    return
                  }
                  try {
                    await props.onSubmit(async () => {
                      const result = await ACC.api('templates.import', { document: document_, overwrite: true })
                      return `${t('templates.imported')}: ${result.imported}`
                    })
                  } catch (error) {
                    setLocalError(error)
                  }
                },
              },
              t('templates.importRun'),
            ),
          ),
        },
        h('div', { className: 'acc-muted' }, t('templates.importHint')),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-import' }, t('templates.importDocument')),
          h('textarea', {
            id: 'acc-template-import',
            className: 'acc-textarea',
            value: importText,
            rows: 12,
            spellCheck: false,
            'aria-invalid': localError !== null ? 'true' : undefined,
            onChange: (event) => setImportText(event.target.value),
          }),
        ),
        h(C.Notice, { tone: 'warn' }, t('templates.importOverwriteHint')),
        localError ? h(C.ErrorBox, { error: localError, label: t('templates.applyFailed') }) : null,
      )
    }

    // create / edit form
    const isEdit = kind === 'edit'
    const idMissing = form.id.trim().length === 0
    const titleZhMissing = form.titleZh.trim().length === 0
    const titleEnMissing = form.titleEn.trim().length === 0
    const contentMissing = form.content.trim().length === 0
    const invalid = idMissing || titleZhMissing || titleEnMissing || contentMissing
    const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/
    const idInvalidPattern = !idMissing && !idPattern.test(form.id.trim())
    const fieldError = (missing) => missing ? { 'aria-invalid': 'true' } : {}
    return h(
      C.Modal,
      {
        title: isEdit ? t('templates.editTitle') : t('templates.newTitle'),
        onClose: props.onClose,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.cancel')),
          h(
            C.Btn,
            {
              tone: 'primary',
              disabled: props.busy || invalid || idInvalidPattern,
              onClick: async () => {
                setLocalError(null)
                const document_ = buildDocument(form)
                try {
                  await props.onSubmit(async () => {
                    if (isEdit) {
                      await ACC.api('templates.update', { id: form.id, template: document_ })
                      return t('templates.saved')
                    }
                    await ACC.api('templates.create', { template: document_ })
                    return t('templates.saved')
                  })
                } catch (error) {
                  setLocalError(error)
                }
              },
            },
            props.busy ? t('templates.saving') : isEdit ? t('templates.saveEdit') : t('templates.saveCreate'),
          ),
        ),
      },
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
            disabled: isEdit,
            placeholder: 'my-template',
            ...fieldError(idMissing || idInvalidPattern),
            onChange: (event) => setField('id', event.target.value),
          }),
          h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, idInvalidPattern ? t('templates.form.idInvalid') : t('templates.form.idHint')),
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-category' }, t('templates.form.category')),
          h(
            'select',
            { id: 'acc-template-form-category', className: 'acc-select', value: form.category, onChange: (event) => setField('category', event.target.value) },
            CATEGORY_IDS.map((id) => h('option', { key: id, value: id }, t(`templates.category.${id}`))),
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
            ...fieldError(titleZhMissing),
            onChange: (event) => setField('titleZh', event.target.value),
          }),
          titleZhMissing ? h('span', { style: { fontSize: '11px', color: 'var(--acc-danger-text, #b42318)' } }, t('templates.form.required')) : null,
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
            ...fieldError(titleEnMissing),
            onChange: (event) => setField('titleEn', event.target.value),
          }),
          titleEnMissing ? h('span', { style: { fontSize: '11px', color: 'var(--acc-danger-text, #b42318)' } }, t('templates.form.required')) : null,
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
          h('input', { id: 'acc-template-form-target', className: 'acc-input acc-mono', type: 'text', value: form.target, onChange: (event) => setField('target', event.target.value) }),
        ),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-template-form-tags' }, t('templates.form.tags')),
          h('input', { id: 'acc-template-form-tags', className: 'acc-input', type: 'text', value: form.tags, placeholder: 'a, b', onChange: (event) => setField('tags', event.target.value) }),
        ),
      ),
      h(
        'div',
        { className: 'acc-field' },
        h('label', { className: 'acc-label', htmlFor: 'acc-template-form-content' }, t('templates.form.content')),
        h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('templates.form.contentHint')),
        h('textarea', {
          id: 'acc-template-form-content',
          className: 'acc-textarea',
          value: form.content,
          rows: 12,
          spellCheck: false,
          ...fieldError(contentMissing),
          onChange: (event) => setField('content', event.target.value),
        }),
        contentMissing ? h('span', { style: { fontSize: '11px', color: 'var(--acc-danger-text, #b42318)' } }, t('templates.form.required')) : null,
        h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, `${t('templates.form.variablesNote')}: ${placeholdersOf(form.content).join(', ') || '—'}`),
      ),
      localError ? h(C.ErrorBox, { error: localError, label: t('templates.applyFailed') }) : null,
    )
  }

  ACC.registerPage({
    id: 'templates',
    titleKey: 'nav.templates',
    order: 80,
    group: 'edit',
    render: (props) => h(TemplatesPage, props),
  })
})()
