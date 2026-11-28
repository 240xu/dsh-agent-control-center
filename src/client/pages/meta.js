/* Agent information page — two read-only views (Agents / Presets) plus the
 * redacted configuration export and the import pipeline. Host configuration
 * writes are not possible here: every host-config section is labelled BLOCKED
 * from the host response, never faked locally. */
(function metaPage() {
  /* Layout only: the host scrolls the content column, so pages never take over
   * height/overflow. Colors/typography come from the shared acc-* classes. */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px' }
  const TEXTAREA_STYLE = { width: '100%', minHeight: '160px', resize: 'vertical' }
  const TABS = [
    { id: 'agents', key: 'meta.tabAgents' },
    { id: 'presets', key: 'meta.tabPresets' },
    { id: 'export', key: 'meta.tabExport' },
    { id: 'import', key: 'meta.tabImport' },
  ]

  /** @param {any} block @param {{ value?: string, fallback?: string }} [options] */
  function blockValue(block, options) {
    const opts = options || {}
    if (block === null || block === undefined || typeof block !== 'object') return '—'
    if (block.available === false) return opts.fallback || '—'
    const value = block[opts.value || 'value']
    return value === null || value === undefined || value === '' ? '—' : value
  }

  /** @param {any} block @param {Function} t */
  function unavailableReason(block, t) {
    if (block === null || block === undefined || typeof block !== 'object') return String(t('common.unknown'))
    if (block.available === false) return String(block.reason || t('common.unavailable'))
    return ''
  }

  /** @param {string} value @param {Function} t */
  function yesNoBadge(value, t) {
    const tone = value === true ? 'success' : value === false ? 'neutral' : 'warn'
    const label = value === true ? t('meta.yes') : value === false ? t('meta.no') : t('common.unknown')
    return h(C.Badge, { tone }, label)
  }

  /** @param {any} model @param {Function} t */
  function modelText(model, t) {
    if (model === null || model === undefined || model.available !== true) return String(t('common.unavailable'))
    const value = model.value || {}
    return `${String(value.provider || '?')}/${String(value.model || '?')}${value.reasoningEffort ? ` · ${String(value.reasoningEffort)}` : ''}`
  }

  /** @param {string} text @param {string} name */
  function downloadText(text, name) {
    try {
      const blob = new Blob([text], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = name
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch {
      // Download is a convenience only; the JSON stays visible in the modal.
    }
  }

  /** @param {string} text @returns {number} UTF-8 byte length without Node buffers */
  function utf8Bytes(value) {
    try {
      return new TextEncoder().encode(value).length
    } catch {
      return value.length
    }
  }

  /** @param {any} preview @param {Function} t */
  function unifiedDiffText(preview, t) {
    const lines = []
    const show = (value) => (value === null || value === undefined || value === '' ? '∅' : String(value))
    const diff = preview.diff || {}
    const presets = diff.presets || { added: [], removed: [], modified: [] }
    for (const entry of presets.added || []) lines.push(`+++ ${t('meta.importAdded')} ${entry.id}${entry.name ? ` (${entry.name})` : ''}`)
    for (const entry of presets.removed || []) lines.push(`--- ${t('meta.importRemoved')} ${entry.id}${entry.name ? ` (${entry.name})` : ''}`)
    for (const entry of presets.modified || []) {
      lines.push(`--- ${t('meta.importCurrent')} ${entry.id}`)
      lines.push(`+++ ${t('meta.importTarget')} ${entry.id}`)
      for (const field of entry.fields || []) {
        lines.push(`- ${field.field}: ${show(field.current)}`)
        lines.push(`+ ${field.field}: ${show(field.target)}`)
      }
      const composition = entry.composition
      if (composition && composition.changed === true) {
        for (const line of composition.removed || []) lines.push(`- ${line.line}: ${line.text}`)
        for (const line of composition.added || []) lines.push(`+ ${line.line}: ${line.text}`)
        if (composition.truncated) lines.push(`… ${t('meta.importDiffTruncated')}`)
      }
    }
    const models = diff.models || { changed: false, fields: [] }
    if (models.changed) {
      lines.push(`--- ${t('meta.importModels')} ${t('meta.importCurrent')}`)
      lines.push(`+++ ${t('meta.importModels')} ${t('meta.importTarget')}`)
      for (const field of models.fields || []) {
        if (!field.changed) continue
        lines.push(`- ${field.field}: ${show(field.current)}`)
        lines.push(`+ ${field.field}: ${show(field.target)}`)
      }
    }
    if (lines.length === 0) lines.push(t('meta.importDiffEmpty'))
    return lines.join('\n')
  }

  /** @param {any} writeability @param {Function} t */
  function writeabilityRows(writeability, t) {
    if (writeability === null || writeability === undefined || typeof writeability !== 'object') return []
    const labels = {
      pluginState: t('meta.importPluginState'),
      hostPresets: t('meta.importHostPresets'),
      hostModels: t('meta.importHostModels'),
      hostAgents: t('meta.importHostAgents'),
    }
    const rows = []
    for (const key of Object.keys(labels)) {
      const entry = writeability[key]
      if (entry === null || entry === undefined || typeof entry !== 'object') continue
      rows.push({
        key,
        target: labels[key],
        status: entry.available === true
          ? h(C.Badge, { tone: 'success' }, t('meta.importWritable'))
          : entry.code === 'not_applied'
            ? h(C.Badge, { tone: 'warn' }, t('meta.importNotApplied'))
            : h(C.Badge, { tone: 'danger' }, t('meta.importBlocked')),
        reason: String(entry.reason || ''),
        hint: String(entry.hint || ''),
      })
    }
    return rows
  }

  /** @param {{ t: Function }} props */
  function AgentsView(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('meta.agents', {}, context), [])
    if (state.status === 'loading') return h(C.Loading, { label: t('common.loading') })
    if (state.status === 'error') return h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('meta.loadFailed') })
    const data = state.data
    if (data.available === false) return h(C.Empty, { title: t('meta.agentsUnavailable'), hint: String(data.reason || '') })
    const agents = data.agents && data.agents.available === true ? data.agents.items : []
    const md = data.agentsMd || {}
    const models = data.models || {}
    const sessions = data.sessions || {}
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        { title: t('meta.agentsTitle'), subtitle: t('meta.agentsHint'), actions: h(C.Btn, { onClick: state.reload }, t('common.refresh')) },
        agents.length === 0
          ? h(C.Empty, { title: t('meta.noAgents'), hint: t('meta.noAgentsHint') })
          : h(C.Table, {
              columns: [
                { key: 'name', label: t('meta.agentName'), render: (row) => (row.name && row.name.available === true && row.name.value ? String(row.name.value) : h('span', { className: 'acc-mono' }, String(row.id))) },
                { key: 'id', label: t('meta.agentId'), render: (row) => h('span', { className: 'acc-mono' }, String(row.id)) },
                { key: 'preset', label: t('meta.agentPreset'), render: (row) => (row.preset && row.preset.available === true ? String(row.preset.value) : h(C.Badge, { tone: 'warn', title: unavailableReason(row.preset, t) }, t('common.unavailable'))) },
                { key: 'model', label: t('meta.agentModel'), render: (row) => modelText(row.model, t) },
                { key: 'status', label: t('meta.agentStatus'), render: (row) => h(C.Badge, { tone: row.status === 'running' ? 'info' : 'neutral' }, row.status === 'running' ? t('meta.running') : row.status === 'idle' ? t('meta.idle') : String(row.status || t('common.unknown'))) },
                { key: 'sessions', label: t('meta.agentSessions'), align: 'right', render: (row) => String(blockValue(row.sessions)) },
                { key: 'tools', label: t('meta.agentTools'), align: 'right', render: (row) => String(blockValue(row.toolCount)) },
                {
                  key: 'agentsMd',
                  label: t('meta.agentAgentsMd'),
                  render: (row) => {
                    const state_ = row.agentsMd || {}
                    if (state_.available === false) return h(C.Badge, { tone: 'warn', title: String(state_.reason || '') }, t('common.unavailable'))
                    return h('span', { className: 'acc-row' }, h(C.Badge, { tone: state_.present === true ? 'success' : 'neutral' }, `${t('meta.agentsMdPresent')}: ${state_.present === true ? t('meta.yes') : t('meta.no')}`), h(C.Badge, { tone: state_.inChain === true ? 'success' : state_.inChain === false ? 'neutral' : 'warn' }, `${t('meta.agentsMdInChain')}: ${state_.inChain === true ? t('meta.yes') : state_.inChain === false ? t('meta.no') : t('common.unknown')}`))
                  },
                },
              ],
              rows: agents,
              rowKey: 'id',
            }),
        Array.isArray(data.notes) && data.notes.length > 0 ? h('ul', { className: 'acc-muted' }, data.notes.map((note, index) => h('li', { key: String(index) }, String(note)))) : null,
      ),
      h(
        C.Card,
        { title: t('meta.agentsMdTitle') },
        md.available === false
          ? h(C.Notice, { tone: 'warn' }, `${t('meta.agentsMdUnavailable')} ${String(md.reason || '')}`)
          : h(
              'div',
              { style: STACK_STYLE },
              h(C.KeyValues, {
                items: [
                  { label: t('meta.agentsMdPresent'), value: yesNoBadge(md.present === true, t) },
                  { label: t('meta.agentsMdInChain'), value: yesNoBadge(md.inChain, t) },
                  { label: t('meta.agentsMdFiles'), value: String(md.fileCount === undefined ? '—' : md.fileCount) },
                  { label: t('meta.source'), value: String(md.source || '') },
                  { label: t('meta.basis'), value: String(md.basis || '') },
                ],
              }),
              Array.isArray(md.files) && md.files.length > 0
                ? h(C.Table, {
                    columns: [
                      { key: 'path', label: t('common.path'), render: (row) => h('span', { className: 'acc-mono' }, String(row.path)) },
                      { key: 'scope', label: t('meta.scope'), render: (row) => String(row.scope || '—') },
                      { key: 'exists', label: t('meta.exists'), render: (row) => yesNoBadge(row.exists === true, t) },
                      { key: 'inChain', label: t('meta.agentsMdInChain'), render: (row) => yesNoBadge(row.inChain, t) },
                    ],
                    rows: md.files,
                    rowKey: 'path',
                  })
                : h(C.Notice, { tone: 'info' }, t('meta.agentsMdNoFiles')),
            ),
      ),
      h(
        C.Card,
        { title: t('meta.modelsTitle') },
        h(C.KeyValues, {
          items: [
            { label: t('meta.defaultModel'), value: models.default && models.default.available === true ? modelText(models.default, t) : String((models.default && models.default.reason) || t('common.unavailable')) },
            { label: t('meta.sessionsTotal'), value: sessions.available === true ? String(sessions.total) : String(t('common.unavailable')) },
          ],
        }),
        models.default && models.default.available === true && models.default.basis ? h(C.Notice, { tone: 'info' }, String(models.default.basis)) : null,
      ),
    )
  }

  /** @param {{ t: Function, presetId: string, onClose: Function }} props */
  function PresetDetailModal(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('meta.preset', { presetId: props.presetId }, context), [props.presetId])
    return h(
      C.Modal,
      { title: `${t('meta.presetDetail')} · ${props.presetId}`, onClose: props.onClose },
      state.status === 'loading'
        ? h(C.Loading, { label: t('common.loading') })
        : state.status === 'error'
          ? h(C.ErrorBox, { error: state.error, label: t('meta.loadFailed') })
          : state.data.available === false
            ? h(C.Notice, { tone: 'warn' }, String(state.data.reason || t('common.unavailable')))
            : h(
              'div',
              { style: STACK_STYLE },
              h(C.KeyValues, {
                items: [
                  { label: t('meta.presetName'), value: String(state.data.preset.name || '—') },
                  { label: t('meta.presetDefault'), value: yesNoBadge(state.data.preset.isDefault === true, t) },
                  { label: t('meta.presetBroken'), value: state.data.preset.broken ? String(state.data.preset.broken) : t('common.none') },
                  { label: t('meta.presetModel'), value: modelText(state.data.preset.model, t) },
                  { label: t('meta.presetTools'), value: state.data.preset.tools && state.data.preset.tools.available === true ? `${t('meta.presetToolsVisible')} ${state.data.preset.tools.visible}${state.data.preset.tools.conditional === null ? '' : ` · ${t('meta.presetToolsConditional')} ${state.data.preset.tools.conditional}`}` : String((state.data.preset.tools && state.data.preset.tools.reason) || t('common.unavailable')) },
                  { label: t('meta.presetSessions'), value: String(blockValue(state.data.preset.sessions)) },
                ],
              }),
              h(C.Notice, { tone: 'info' }, t('meta.presetReadonly')),
              h('h4', { className: 'acc-card-title' }, t('meta.presetComposition')),
              state.data.preset.composition && state.data.preset.composition.available === true
                ? h(C.Table, {
                    columns: [
                      { key: 'moduleName', label: t('meta.compositionModule'), render: (row) => h('span', { className: 'acc-mono' }, String(row.moduleName)) },
                      { key: 'entryId', label: t('meta.compositionEntry'), render: (row) => String(row.entryId || '—') },
                      { key: 'enabled', label: t('meta.compositionEnabled'), render: (row) => String(row.enabled) },
                      { key: 'condition', label: t('meta.compositionCondition'), render: (row) => String(row.condition || '—') },
                    ],
                    rows: state.data.preset.composition.rows,
                    rowKey: 'moduleName',
                  })
                : h(C.Notice, { tone: 'warn' }, String((state.data.preset.composition && state.data.preset.composition.reason) || t('common.unavailable'))),
              h(C.Truncated, { truncated: state.data.preset.composition && state.data.preset.composition.truncated === true, label: t('meta.compositionTruncated') }),
              h('h4', { className: 'acc-card-title' }, t('meta.presetDocument')),
              state.data.document && state.data.document.available === true
                ? h(C.Code, { text: String(state.data.document.content || '') })
                : h(C.Notice, { tone: 'warn' }, String((state.data.document && state.data.document.reason) || t('meta.presetNoDocument'))),
              state.data.document && state.data.document.available === true && state.data.document.truncated === true ? h(C.Notice, { tone: 'warn' }, t('meta.presetDocumentTruncated')) : null,
            ),
    )
  }

  /** @param {{ t: Function }} props */
  function PresetsView(props) {
    const t = props.t
    const [selected, setSelected] = ACC.useState('')
    const state = ACC.useAsync((context) => ACC.api('meta.presets', {}, context), [])
    if (state.status === 'loading') return h(C.Loading, { label: t('common.loading') })
    if (state.status === 'error') return h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('meta.loadFailed') })
    const data = state.data
    if (data.available === false) return h(C.Empty, { title: t('meta.presetsUnavailable'), hint: String(data.reason || '') })
    const items = Array.isArray(data.items) ? data.items : []
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        { title: t('meta.presetsTitle'), subtitle: t('meta.presetsHint'), actions: h(C.Btn, { onClick: state.reload }, t('common.refresh')) },
        items.length === 0
          ? h(C.Empty, { title: t('meta.noPresets'), hint: t('meta.noPresetsHint') })
          : h(C.Table, {
              columns: [
                { key: 'name', label: t('meta.presetName'), render: (row) => h('button', { type: 'button', className: 'acc-btn acc-btn-ghost', onClick: () => setSelected(String(row.id)) }, String(row.name || row.id)) },
                { key: 'id', label: t('meta.presetId'), render: (row) => h('span', { className: 'acc-mono' }, String(row.id)) },
                { key: 'default', label: t('meta.presetDefault'), render: (row) => (row.isDefault === true ? h(C.Badge, { tone: 'info' }, t('meta.yes')) : '—') },
                { key: 'source', label: t('meta.presetSource'), render: (row) => (row.composition && row.composition.available === true ? `${row.composition.rowCount} ${t('meta.rowsUnit')}` : String((row.composition && row.composition.reason) || t('common.unavailable'))) },
                { key: 'model', label: t('meta.presetModel'), render: (row) => modelText(row.model, t) },
                { key: 'tools', label: t('meta.presetTools'), render: (row) => (row.tools && row.tools.available === true ? `${t('meta.presetToolsVisible')} ${row.tools.visible}${row.tools.conditional === null ? '' : ` · ${t('meta.presetToolsConditional')} ${row.tools.conditional}`}` : String(t('common.unavailable'))) },
                { key: 'sessions', label: t('meta.presetSessions'), align: 'right', render: (row) => String(blockValue(row.sessions)) },
                { key: 'broken', label: t('meta.presetBroken'), render: (row) => (row.broken ? h(C.Badge, { tone: 'danger', title: String(row.broken) }, t('meta.broken')) : '—') },
              ],
              rows: items,
              rowKey: 'id',
            }),
        h(C.Truncated, { truncated: data.truncated === true, label: `${t('meta.presetsTruncated')} ${data.total}` }),
        Array.isArray(data.notes) && data.notes.length > 0 ? h('ul', { className: 'acc-muted' }, data.notes.map((note, index) => h('li', { key: String(index) }, String(note)))) : null,
      ),
      selected.length > 0 ? h(PresetDetailModal, { t, presetId: selected, onClose: () => setSelected('') }) : null,
    )
  }

  /** @param {{ t: Function }} props */
  function ExportView(props) {
    const t = props.t
    const [exported, setExported] = ACC.useState(null)
    const [error, setError] = ACC.useState(null)
    const [busy, setBusy] = ACC.useState(false)
    const [open, setOpen] = ACC.useState(false)

    const generate = () => {
      setBusy(true)
      setError(null)
      ACC.api('meta.export', {})
        .then((value) => {
          setExported(value)
          setOpen(true)
        })
        .catch((failure) => setError(failure))
        .finally(() => setBusy(false))
    }

    const text = exported === null ? '' : JSON.stringify(exported, null, 2)
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        { title: t('meta.exportTitle'), subtitle: t('meta.exportHint') },
        h(C.Notice, { tone: 'info' }, t('meta.exportRedaction')),
        h(
          C.Toolbar,
          null,
          h(C.Btn, { tone: 'primary', onClick: generate, disabled: busy }, busy ? t('common.loading') : t('meta.exportGenerate')),
          exported === null ? null : h(C.Btn, { onClick: () => setOpen(true) }, t('meta.exportReopen')),
          exported === null ? null : h(C.Btn, { onClick: () => downloadText(text, 'dcc-config-export.json') }, t('meta.exportDownload')),
        ),
        error === null ? null : h(C.ErrorBox, { error, label: t('meta.exportFailed') }),
        exported === null ? h(C.Empty, { title: t('meta.exportEmpty'), hint: t('meta.exportEmptyHint') }) : null,
      ),
      open && exported !== null
        ? h(
            C.Modal,
            { title: t('meta.exportTitle'), onClose: () => setOpen(false) },
            h(C.Notice, { tone: 'info' }, t('meta.exportRedaction')),
            Array.isArray(exported.warnings) && exported.warnings.length > 0 ? h(C.Notice, { tone: 'warn' }, exported.warnings.join(' · ')) : null,
            exported.truncated === true ? h(C.Notice, { tone: 'warn' }, String(exported.truncationReason || t('meta.exportTruncated'))) : null,
            h(C.KeyValues, {
              items: [
                { label: t('meta.exportSchemaVersion'), value: String(exported.schemaVersion) },
                { label: t('meta.exportedAt'), value: String(exported.exportedAt) },
                { label: t('meta.exportBytes'), value: ACC.fmt.bytes(utf8Bytes(text)) },
                { label: t('meta.exportPresets'), value: Array.isArray(exported.presets) ? String(exported.presets.length) : '0' },
                { label: t('meta.exportAgents'), value: Array.isArray(exported.agents) ? String(exported.agents.length) : '0' },
              ],
            }),
            h(C.Code, { text }),
            h(
              C.Toolbar,
              null,
              h(C.Btn, { onClick: () => downloadText(text, 'dcc-config-export.json') }, t('meta.exportDownload')),
              h(C.Btn, { tone: 'ghost', onClick: () => setOpen(false) }, t('common.close')),
            ),
          )
        : null,
    )
  }

  /** @param {{ t: Function }} props */
  function ImportView(props) {
    const t = props.t
    const [text, setText] = ACC.useState('')
    const [preview, setPreview] = ACC.useState(null)
    const [error, setError] = ACC.useState(null)
    const [busy, setBusy] = ACC.useState(false)
    const [confirmOpen, setConfirmOpen] = ACC.useState(false)
    const [applied, setApplied] = ACC.useState(null)

    const runPreview = () => {
      setError(null)
      setApplied(null)
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (parseError) {
        setPreview(null)
        setError(Object.assign(new Error(String(parseError.message || parseError)), { code: 'invalid_json' }))
        return
      }
      setBusy(true)
      ACC.api('meta.importPreview', { document: parsed })
        .then((value) => setPreview(value))
        .catch((failure) => {
          setPreview(null)
          setError(failure)
        })
        .finally(() => setBusy(false))
    }

    const runApply = () => {
      setConfirmOpen(false)
      setBusy(true)
      setError(null)
      let parsed
      try {
        parsed = JSON.parse(text)
      } catch (parseError) {
        setBusy(false)
        setError(Object.assign(new Error(String(parseError.message || parseError)), { code: 'invalid_json' }))
        return
      }
      ACC.api('meta.importApply', { document: parsed, confirm: true })
        .then((value) => setApplied(value))
        .catch((failure) => setError(failure))
        .finally(() => setBusy(false))
    }

    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        { title: t('meta.importTitle'), subtitle: t('meta.importHint') },
        h(C.Notice, { tone: 'warn' }, t('meta.importLimits')),
        h('textarea', {
          className: 'acc-code',
          style: TEXTAREA_STYLE,
          value: text,
          placeholder: t('meta.importPlaceholder'),
          onChange: (event) => setText(event.target.value),
          'aria-label': t('meta.importDocument'),
        }),
        h(
          C.Toolbar,
          null,
          h(C.Btn, { tone: 'primary', onClick: runPreview, disabled: busy || text.trim().length === 0 }, busy ? t('common.loading') : t('meta.importPreview')),
          text.length === 0 ? null : h(C.Btn, { tone: 'ghost', onClick: () => { setText(''); setPreview(null); setError(null); setApplied(null) } }, t('meta.importClear')),
        ),
        error === null ? null : h(C.ErrorBox, { error, label: t('meta.importParseFailed') }),
      ),
      preview === null
        ? null
        : h(
            C.Card,
            { title: t('meta.importDiffTitle') },
            h(C.KeyValues, {
              items: [
                { label: t('meta.exportSchemaVersion'), value: String(preview.documentSummary ? preview.documentSummary.schemaVersion : '') },
                { label: t('meta.exportedAt'), value: String((preview.documentSummary && preview.documentSummary.exportedAt) || '—') },
                { label: t('meta.exportPresets'), value: String(preview.documentSummary ? preview.documentSummary.presetCount : 0) },
                { label: t('meta.exportAgents'), value: String(preview.documentSummary ? preview.documentSummary.agentCount : 0) },
                { label: t('meta.importUnchanged'), value: String(preview.diff && preview.diff.presets ? preview.diff.presets.unchanged : '—') },
              ],
            }),
            h(C.Notice, { tone: 'info' }, t('meta.importDiffHint')),
            h(C.Code, { text: unifiedDiffText(preview, t) }),
            h('h4', { className: 'acc-card-title' }, t('meta.importWriteability')),
            h(C.Table, {
              columns: [
                { key: 'target', label: t('meta.importTargetSection') },
                { key: 'status', label: t('meta.importStatus') },
                { key: 'reason', label: t('common.reason') },
                { key: 'hint', label: t('common.detail') },
              ],
              rows: writeabilityRows(preview.writeability, t),
              rowKey: 'key',
            }),
            preview.writeability && preview.writeability.hostPresets && preview.writeability.hostPresets.available === false
              ? h(C.Notice, { tone: 'danger' }, `${t('meta.importBlockedNotice')} ${String(preview.writeability.hostPresets.reason || '')}`)
              : null,
            h(
              C.Toolbar,
              null,
              h(C.Btn, { tone: 'primary', onClick: () => setConfirmOpen(true), disabled: busy || !(preview.applySupported && preview.applySupported.pluginState === true) }, t('meta.importApply')),
            ),
            h(C.Notice, { tone: 'info' }, t('meta.importApplyHint')),
          ),
      applied === null
        ? null
        : h(
            C.Card,
            { title: t('meta.importAppliedTitle') },
            h(C.Notice, { tone: 'success' }, t('meta.importApplied')),
            h(C.KeyValues, {
              items: [
                { label: t('meta.importSnapshot'), value: h('span', { className: 'acc-mono' }, String(applied.pluginState ? applied.pluginState.path : '')) },
                { label: t('meta.importHash'), value: h('span', { className: 'acc-mono' }, String(applied.pluginState ? applied.pluginState.hash : '')) },
                { label: t('meta.importHostPresets'), value: applied.hostConfig && applied.hostConfig.available === false ? h(C.Badge, { tone: 'danger' }, t('meta.importBlocked')) : h(C.Badge, { tone: 'success' }, t('meta.importWritable')) },
                { label: t('meta.importHostModels'), value: applied.models && applied.models.available === false ? h(C.Badge, { tone: 'warn' }, t('meta.importNotApplied')) : h(C.Badge, { tone: 'success' }, t('meta.importWritable')) },
                { label: t('meta.importRollback'), value: String(applied.rollback ? applied.rollback.reason : '') },
              ],
            }),
            applied.hostConfig && applied.hostConfig.available === false ? h(C.Notice, { tone: 'danger' }, `${t('meta.importBlockedNotice')} ${String(applied.hostConfig.reason || '')}`) : null,
            applied.models && applied.models.available === false ? h(C.Notice, { tone: 'warn' }, String(applied.models.reason || '')) : null,
            applied.agents && applied.agents.available === false ? h(C.Notice, { tone: 'warn' }, String(applied.agents.reason || '')) : null,
          ),
      confirmOpen
        ? h(
            C.Modal,
            { title: t('meta.importConfirmTitle'), onClose: () => setConfirmOpen(false) },
            h(C.Notice, { tone: 'warn' }, t('meta.importConfirmBody')),
            h(C.Notice, { tone: 'danger' }, t('meta.importBlockedNotice')),
            h(
              C.Toolbar,
              null,
              h(C.Btn, { tone: 'primary', onClick: runApply }, t('common.confirm')),
              h(C.Btn, { tone: 'ghost', onClick: () => setConfirmOpen(false) }, t('common.cancel')),
            ),
          )
        : null,
    )
  }

  /** @param {{ t: Function }} props */
  function MetaPage(props) {
    const t = props.t
    const [tab, setTab] = ACC.useState('agents')
    return h(
      'div',
      { style: PAGE_STYLE },
      h(
        C.Toolbar,
        null,
        TABS.map((entry) => h(C.Btn, { key: entry.id, tone: tab === entry.id ? 'primary' : 'default', onClick: () => setTab(entry.id) }, t(entry.key))),
      ),
      tab === 'agents'
        ? h(AgentsView, { t })
        : tab === 'presets'
          ? h(PresetsView, { t })
          : tab === 'export'
            ? h(ExportView, { t })
            : h(ImportView, { t }),
    )
  }

  ACC.registerPage({
    id: 'meta',
    titleKey: 'nav.meta',
    order: 50,
    render: (props) => h(MetaPage, props),
  })
})()
