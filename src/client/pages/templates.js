/* Templates page — category/search list, source + rendered dual view, variable
 * form, diff-before-apply through module A's save pipeline, and user-template
 * CRUD (create / edit / import / export / delete) limited to the plugin's own
 * directory. */
(function templatesPage() {
  const CATEGORY_IDS = ['agents', 'convention', 'persona', 'tooling', 'diagnostics']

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

  /** @param {{ filename: string, mime: string, text: string }} input */
  function download(input) {
    const blob = new Blob([input.text], { type: input.mime })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = input.filename
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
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

  /** @param {{ category: string, t: Function }} props */
  function CategoryBadge(props) {
    return h(C.Badge, { tone: 'info' }, props.t(`templates.category.${props.category}`))
  }

  /** @param {{ source: string, t: Function }} props */
  function SourceBadge(props) {
    return h(C.Badge, { tone: props.source === 'builtin' ? 'neutral' : 'success' }, props.t(props.source === 'builtin' ? 'templates.sourceBuiltin' : 'templates.sourceUser'))
  }

  /**
   * Detail pane for one template: variables form, source/rendered tabs, and the
   * diff → confirm → apply flow.
   * @param {{ id: string, t: Function }} props
   */
  function TemplateDetail(props) {
    const { id, t } = props
    const detail = ACC.useAsync((context) => ACC.api('templates.get', { id }, context), [id])
    const [vars, setVars] = useState({})
    const [tab, setTab] = useState('source')
    const [rendered, setRendered] = useState(null)
    const [renderError, setRenderError] = useState(null)
    const [rendering, setRendering] = useState(false)
    const [applyOpen, setApplyOpen] = useState(false)
    const [pathValue, setPathValue] = useState('')
    const [preview, setPreview] = useState(null)
    const [previewError, setPreviewError] = useState(null)
    const [previewing, setPreviewing] = useState(false)
    const [applying, setApplying] = useState(false)
    const [applied, setApplied] = useState(null)

    useEffect(() => {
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

    const initialValues = useMemo(() => {
      const out = {}
      const declared = data && Array.isArray(data.variables) ? data.variables : []
      for (const variable of declared) {
        if (typeof variable.default === 'string') out[variable.name] = variable.default
      }
      return out
    }, [data])

    useEffect(() => {
      setVars(initialValues)
    }, [initialValues])

    const runRender = useCallback(async () => {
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

    const openApply = useCallback(() => {
      const target = data && typeof data.target === 'string' && data.target.length > 0 ? data.target : 'AGENTS.md'
      setPathValue(target)
      setPreview(null)
      setPreviewError(null)
      setApplied(null)
      setApplyOpen(true)
    }, [data])

    const runPreview = useCallback(async () => {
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

    const runApply = useCallback(async () => {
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
        }
      } catch (error) {
        setPreviewError(error)
      } finally {
        setApplying(false)
      }
    }, [id, pathValue, vars, preview])

    if (detail.status === 'loading') return h(C.Loading, { label: t('common.loading') })
    if (detail.status === 'error') return h(C.ErrorBox, { error: detail.error, onRetry: detail.reload, label: t('templates.failed') })

    const missing = rendered && Array.isArray(rendered.missing) ? rendered.missing : (data && data.preview && Array.isArray(data.preview.missing) ? data.preview.missing : [])
    const renderedText = rendered !== null ? rendered.text : (data && data.preview ? data.preview.text : '')
    const autoFilled = rendered !== null && Array.isArray(rendered.autoFilled) ? rendered.autoFilled : (data && data.preview && Array.isArray(data.preview.autoFilled) ? data.preview.autoFilled : [])

    return h(
      'div',
      { className: 'acc-content-inner' },
      h(
        C.Card,
        {
          title: localized(data.title),
          subtitle: localized(data.description) || `${t('templates.source')}: ${t(data.source === 'builtin' ? 'templates.sourceBuiltin' : 'templates.sourceUser')} · ${data.id}`,
          actions: h(
            'div',
            { className: 'acc-row' },
            h(CategoryBadge, { category: data.category, t }),
            h(SourceBadge, { source: data.source, t }),
            h(C.Btn, { tone: 'primary', onClick: openApply }, t('templates.apply')),
          ),
        },
        h(C.KeyValues, {
          items: [
            { label: 'ID', value: h('span', { className: 'acc-mono' }, data.id) },
            { label: t('templates.targetHint'), value: data.target ? h('span', { className: 'acc-mono' }, data.target) : '—' },
            { label: t('templates.vars'), value: placeholders.length > 0 ? placeholders.map((item) => item.name).join(', ') : '—' },
            { label: t('templates.bytes'), value: ACC.fmt.bytes(data.bytes) },
          ],
        }),
        data.source === 'builtin' ? h(C.Notice, { tone: 'info' }, t('templates.builtinReadonly')) : null,
        placeholders.length > 0
          ? h(
            'div',
            null,
            h('div', { className: 'acc-muted' }, t('templates.varsHint')),
            h(
              'div',
              { className: 'acc-row', style: { marginTop: '6px' } },
              placeholders.map((item) => h(
                'label',
                { key: item.name, className: 'acc-row', style: { gap: '4px' } },
                h('span', { className: 'acc-mono' }, item.name),
                item.auto === true && typeof vars[item.name] !== 'string'
                  ? h(C.Badge, { tone: 'neutral' }, t('templates.varAuto'))
                  : h('input', {
                    className: 'acc-select',
                    type: 'text',
                    value: typeof vars[item.name] === 'string' ? vars[item.name] : '',
                    placeholder: item.declared ? '' : t('templates.varMissing'),
                    onChange: (event) => setVars((previous) => ({ ...previous, [item.name]: event.target.value })),
                    style: { minWidth: '140px' },
                  }),
              )),
            ),
          )
          : null,
        h(
          'div',
          { className: 'acc-row' },
          h(C.Btn, { onClick: runRender, disabled: rendering }, rendering ? t('templates.rendering') : t('templates.render')),
          h(C.Btn, { tone: 'ghost', onClick: () => setTab('source') }, t('templates.sourceCode')),
          h(C.Btn, { tone: 'ghost', onClick: () => setTab('rendered') }, t('templates.rendered')),
        ),
        renderError ? h(C.ErrorBox, { error: renderError, label: t('templates.failed') }) : null,
        missing.length > 0
          ? h(C.Notice, { tone: 'warn' }, `${t('templates.missingVars')}：${missing.join(', ')}`)
          : null,
        autoFilled.length > 0
          ? h(C.Notice, { tone: 'info' }, `${t('templates.varAuto')}：${autoFilled.join(', ')}`)
          : null,
        h(C.Code, { text: tab === 'source' ? data.content : renderedText }),
      ),
      applyOpen
        ? h(
          C.Modal,
          { title: t('templates.applyTitle'), onClose: () => setApplyOpen(false) },
          h('div', { className: 'acc-muted' }, t('templates.applyHint')),
          h(
            'label',
            { className: 'acc-row', style: { gap: '6px' } },
            h('span', null, t('templates.pathLabel')),
            h('input', {
              className: 'acc-select acc-grow',
              type: 'text',
              value: pathValue,
              onChange: (event) => setPathValue(event.target.value),
              placeholder: 'AGENTS.md',
            }),
          ),
          h('div', { className: 'acc-muted' }, t('templates.pathHint')),
          h(
            'div',
            { className: 'acc-row' },
            h(C.Btn, { onClick: runPreview, disabled: previewing || pathValue.length === 0 }, previewing ? t('templates.previewing') : t('templates.preview')),
          ),
          previewError ? h(C.ErrorBox, { error: previewError, label: t('templates.previewFailed') }) : null,
          preview !== null
            ? h(
              'div',
              null,
              h(C.KeyValues, {
                items: [
                  { label: t('common.path'), value: h('span', { className: 'acc-mono' }, preview.path) },
                  { label: t('templates.addedRemoved', { added: preview.added, removed: preview.removed }), value: preview.exists ? `${ACC.fmt.bytes(preview.currentBytes)} → ${ACC.fmt.bytes(preview.nextBytes)}` : t('common.unknown') },
                  { label: t('templates.diff'), value: preview.writable ? 'writable' : t('templates.notWritable') },
                ],
              }),
              preview.changed === false
                ? h(C.Notice, { tone: 'success' }, t('templates.noChanges'))
                : h(C.Code, { text: preview.diff }),
            )
            : null,
          applied !== null
            ? applied.available === false
              ? h(C.Notice, { tone: 'warn' }, `${t('templates.applyBlocked')}：${applied.code} — ${applied.reason}`)
              : h(C.Notice, { tone: 'success' }, `${t('templates.applyDone')}：${applied.path}${applied.backup ? ` · backup=${applied.backup.name || applied.backup}` : ''}`)
            : null,
          h(
            'div',
            { className: 'acc-row' },
            h(
              C.Btn,
              {
                tone: 'primary',
                disabled: applying || preview === null || preview.changed === false || preview.writable === false || applied !== null,
                onClick: runApply,
              },
              applying ? t('templates.applying') : t('templates.confirmApply'),
            ),
            h(C.Btn, { tone: 'ghost', onClick: () => setApplyOpen(false) }, t('common.close')),
          ),
        )
        : null,
    )
  }

  /** @param {{ t: Function }} props */
  function TemplatesPage(props) {
    const { t } = props
    const [category, setCategory] = useState('')
    const [searchInput, setSearchInput] = useState('')
    const [query, setQuery] = useState('')
    const [selectedId, setSelectedId] = useState(null)
    const [notice, setNotice] = useState(null)
    const [errorNotice, setErrorNotice] = useState(null)
    const [modal, setModal] = useState(null)
    const [busy, setBusy] = useState(false)

    useEffect(() => {
      const timer = setTimeout(() => setQuery(searchInput), 300)
      return () => clearTimeout(timer)
    }, [searchInput])

    const list = ACC.useAsync((context) => ACC.api('templates.list', { category, query }, context), [category, query])

    const runAction = useCallback(async (action) => {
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

    if (list.status === 'loading' && list.data === undefined) return h(C.Loading, { label: t('common.loading') })
    if (list.status === 'error') return h(C.ErrorBox, { error: list.error, onRetry: list.reload, label: t('templates.failed') })

    const data = list.data || { items: [], total: 0, categories: [] }
    const items = Array.isArray(data.items) ? data.items : []
    const rows = items.map((item) => ({ ...item, titleText: localized(item.title) }))

    return h(
      'div',
      { className: 'acc-content-inner' },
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
            h(C.Btn, { tone: 'ghost', onClick: list.reload }, t('templates.refresh')),
          ),
        },
        h(
          C.Toolbar,
          null,
          h(
            'select',
            {
              className: 'acc-select',
              value: category,
              'aria-label': t('templates.category'),
              onChange: (event) => setCategory(event.target.value),
            },
            h('option', { value: '' }, t('templates.allCategories')),
            CATEGORY_IDS.map((id) => {
              const counts = Array.isArray(data.categories) ? data.categories.find((entry) => entry.id === id) : undefined
              return h('option', { key: id, value: id }, `${t(`templates.category.${id}`)}${counts ? ` （${counts.count}）` : ''}`)
            }),
          ),
          h('input', {
            className: 'acc-select acc-grow',
            type: 'search',
            value: searchInput,
            placeholder: t('templates.searchPlaceholder'),
            'aria-label': t('templates.search'),
            onChange: (event) => setSearchInput(event.target.value),
          }),
          h('span', { className: 'acc-muted' }, `${items.length} / ${data.total}`),
        ),
        data.problem ? h(C.Notice, { tone: 'warn' }, `${t('templates.problem')}：${data.problem}`) : null,
        errorNotice ? h(C.ErrorBox, { error: errorNotice, label: t('templates.failed') }) : null,
        notice ? h(C.Notice, { tone: 'success' }, String(notice)) : null,
        h(C.Table, {
          columns: [
            {
              key: 'titleText',
              label: t('templates.name'),
              render: (row) => h(
                'div',
                null,
                h(C.Btn, { tone: 'ghost', onClick: () => setSelectedId(row.id) }, row.titleText),
                h('div', { className: 'acc-muted acc-mono' }, row.id),
              ),
            },
            {
              key: 'source',
              label: t('templates.source'),
              render: (row) => h(SourceBadge, { source: row.source, t }),
            },
            {
              key: 'category',
              label: t('templates.category'),
              render: (row) => h(CategoryBadge, { category: row.category, t }),
            },
            { key: 'variableCount', label: t('templates.vars'), align: 'right', render: (row) => String(row.variableCount) },
            { key: 'bytes', label: t('templates.bytes'), align: 'right', render: (row) => ACC.fmt.bytes(row.bytes) },
            {
              key: 'updatedAt',
              label: t('templates.updated'),
              render: (row) => (row.updatedAt ? ACC.fmt.relTime(row.updatedAt) : '—'),
            },
            {
              key: 'actions',
              label: t('common.detail'),
              render: (row) => h(
                'div',
                { className: 'acc-row' },
                h(C.Btn, { onClick: () => setSelectedId(row.id) }, t('common.detail')),
                h(C.Btn, {
                  onClick: () => {
                    runAction(async () => {
                      const exported = await ACC.api('templates.export', { id: row.id })
                      setModal({ kind: 'export', payload: exported })
                      return null
                    }).catch(() => {})
                  },
                }, t('templates.export')),
                row.source === 'user'
                  ? h(C.Btn, { onClick: () => setModal({ kind: 'edit', payload: row }) }, t('templates.edit'))
                  : null,
                row.source === 'user'
                  ? h(C.Btn, { tone: 'danger', onClick: () => setModal({ kind: 'delete', payload: row }) }, t('templates.delete'))
                  : null,
              ),
            },
          ],
          rows,
          rowKey: 'id',
          empty: h(C.Empty, { title: t('templates.empty'), hint: t('templates.emptyHint') }),
        }),
        h(C.Truncated, { truncated: data.truncated, total: data.total, shown: items.length, label: t('common.truncated', { shown: items.length, total: data.total }) }),
      ),
      selectedId === null
        ? h(C.Empty, { title: t('templates.select') })
        : h(TemplateDetail, { id: selectedId, t }),
      modal === null ? null : h(TemplateModal, {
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
   * One modal for create / edit / import / export / delete.
   * @param {{ modal: any, t: Function, busy: boolean, onClose: Function, onSubmit: Function }} props
   */
  function TemplateModal(props) {
    const { modal, t } = props
    const kind = modal.kind
    const payload = modal.payload || {}
    const [form, setForm] = useState(() => ({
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
    const [importText, setImportText] = useState('')
    const [localError, setLocalError] = useState(null)

    useEffect(() => {
      if (kind !== 'edit') return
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
      return h(
        C.Modal,
        { title: t('templates.exportTitle'), onClose: props.onClose },
        h(C.Code, { text }),
        h(
          'div',
          { className: 'acc-row' },
          h(C.Btn, {
            tone: 'primary',
            onClick: () => download({ filename: payload.filename || `${payload.document.id}.json`, mime: 'application/json;charset=utf-8', text }),
          }, t('templates.download')),
          h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.close')),
        ),
      )
    }

    if (kind === 'delete') {
      return h(
        C.Modal,
        { title: t('templates.deleteTitle'), onClose: props.onClose },
        h(C.Notice, { tone: 'danger' }, t('templates.deleteConfirm')),
        h('div', { className: 'acc-mono' }, payload.id),
        localError ? h(C.ErrorBox, { error: localError, label: t('templates.delete') }) : null,
        h(
          'div',
          { className: 'acc-row' },
          h(C.Btn, {
            tone: 'danger',
            disabled: props.busy,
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
          }, t('templates.delete')),
          h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.cancel')),
        ),
      )
    }

    if (kind === 'import') {
      return h(
        C.Modal,
        { title: t('templates.importTitle'), onClose: props.onClose },
        h('div', { className: 'acc-muted' }, t('templates.importHint')),
        h('textarea', {
          className: 'acc-select',
          value: importText,
          rows: 12,
          style: { fontFamily: 'var(--ds-font-family-code, var(--acc-mono))', fontSize: '11px' },
          onChange: (event) => setImportText(event.target.value),
        }),
        localError ? h(C.ErrorBox, { error: localError, label: t('templates.applyFailed') }) : null,
        h(
          'div',
          { className: 'acc-row' },
          h(C.Btn, {
            tone: 'primary',
            disabled: props.busy || importText.trim().length === 0,
            onClick: async () => {
              setLocalError(null)
              let document
              try {
                document = JSON.parse(importText)
              } catch (error) {
                setLocalError(Object.assign(new Error('JSON 解析失败'), { code: 'bad_request', hint: String(error && error.message) }))
                return
              }
              try {
                await props.onSubmit(async () => {
                  const result = await ACC.api('templates.import', { document, overwrite: true })
                  return `${t('templates.imported')}：${result.imported}`
                })
              } catch (error) {
                setLocalError(error)
              }
            },
          }, t('templates.importRun')),
          h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.cancel')),
        ),
      )
    }

    // create / edit form
    const isEdit = kind === 'edit'
    const invalid = form.id.trim().length === 0 || form.titleZh.trim().length === 0 || form.titleEn.trim().length === 0 || form.content.trim().length === 0
    return h(
      C.Modal,
      { title: isEdit ? t('templates.editTitle') : t('templates.newTitle'), onClose: props.onClose },
      h(
        'div',
        { className: 'acc-row' },
        h('label', { className: 'acc-row', style: { gap: '4px' } },
          h('span', null, t('templates.form.id')),
          h('input', {
            className: 'acc-select',
            type: 'text',
            value: form.id,
            disabled: isEdit,
            placeholder: 'my-template',
            onChange: (event) => setField('id', event.target.value),
          })),
        h('label', { className: 'acc-row', style: { gap: '4px' } },
          h('span', null, t('templates.form.category')),
          h('select', {
            className: 'acc-select',
            value: form.category,
            onChange: (event) => setField('category', event.target.value),
          }, CATEGORY_IDS.map((id) => h('option', { key: id, value: id }, t(`templates.category.${id}`))))),
      ),
      h('div', { className: 'acc-muted' }, t('templates.form.idHint')),
      h(
        'div',
        { className: 'acc-row' },
        h('label', { className: 'acc-row', style: { gap: '4px' } },
          h('span', null, t('templates.form.titleZh')),
          h('input', { className: 'acc-select', type: 'text', value: form.titleZh, onChange: (event) => setField('titleZh', event.target.value) })),
        h('label', { className: 'acc-row', style: { gap: '4px' } },
          h('span', null, t('templates.form.titleEn')),
          h('input', { className: 'acc-select', type: 'text', value: form.titleEn, onChange: (event) => setField('titleEn', event.target.value) })),
      ),
      h(
        'div',
        { className: 'acc-row' },
        h('label', { className: 'acc-row', style: { gap: '4px' } },
          h('span', null, t('templates.form.descZh')),
          h('input', { className: 'acc-select', type: 'text', value: form.descZh, onChange: (event) => setField('descZh', event.target.value) })),
        h('label', { className: 'acc-row', style: { gap: '4px' } },
          h('span', null, t('templates.form.descEn')),
          h('input', { className: 'acc-select', type: 'text', value: form.descEn, onChange: (event) => setField('descEn', event.target.value) })),
      ),
      h(
        'div',
        { className: 'acc-row' },
        h('label', { className: 'acc-row', style: { gap: '4px' } },
          h('span', null, t('templates.form.target')),
          h('input', { className: 'acc-select', type: 'text', value: form.target, onChange: (event) => setField('target', event.target.value) })),
        h('label', { className: 'acc-row', style: { gap: '4px' } },
          h('span', null, t('templates.form.tags')),
          h('input', { className: 'acc-select', type: 'text', value: form.tags, onChange: (event) => setField('tags', event.target.value) })),
      ),
      h('div', { className: 'acc-muted' }, t('templates.form.contentHint')),
      h('textarea', {
        className: 'acc-select',
        value: form.content,
        rows: 12,
        style: { fontFamily: 'var(--ds-font-family-code, var(--acc-mono))', fontSize: '11px' },
        onChange: (event) => setField('content', event.target.value),
      }),
      h('div', { className: 'acc-muted' }, `${t('templates.form.variablesNote')}：${placeholdersOf(form.content).join(', ') || '—'}`),
      localError ? h(C.ErrorBox, { error: localError, label: t('templates.applyFailed') }) : null,
      h(
        'div',
        { className: 'acc-row' },
        h(C.Btn, {
          tone: 'primary',
          disabled: props.busy || invalid,
          onClick: async () => {
            setLocalError(null)
            const document = buildDocument(form)
            try {
              await props.onSubmit(async () => {
                if (isEdit) {
                  await ACC.api('templates.update', { id: form.id, template: document })
                  return t('templates.saved')
                }
                await ACC.api('templates.create', { template: document })
                return t('templates.saved')
              })
            } catch (error) {
              setLocalError(error)
            }
          },
        }, props.busy ? t('templates.saving') : t('templates.save')),
        h(C.Btn, { tone: 'ghost', onClick: props.onClose }, t('common.cancel')),
        invalid ? h('span', { className: 'acc-muted' }, t('templates.form.invalid')) : null,
      ),
    )
  }

  ACC.registerPage({
    id: 'templates',
    titleKey: 'nav.templates',
    order: 80,
    render: (props) => h(TemplatesPage, props),
  })
})()
