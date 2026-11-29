/* Agent information page — Agent/preset views, redacted configuration export
 * and the import pipeline.
 *
 * UX rules kept here:
 *   - Four tabs (Agent / Presets / Export / Import) with real tab semantics and
 *     Left/Right arrow navigation.
 *   - Presets open a detail dialog; host configuration writes are never faked —
 *     every unavailable target is labelled BLOCKED *with the host's reason*.
 *   - Export states the redaction promise before generating and reports the
 *     result inline (counts, bytes, time) with download/copy feedback.
 *   - Import preview is a field-level two-column diff (current vs target), plus
 *     a collapsed raw unified diff for copy/paste. */
(function metaPage() {
  /* Layout only: the host scrolls the content column, so pages never take over
   * height/overflow. Colors/typography come from the shared acc-* classes. */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px' }
  const TABS = [
    { id: 'agents', key: 'meta.tabAgents' },
    { id: 'presets', key: 'meta.tabPresets' },
    { id: 'export', key: 'meta.tabExport' },
    { id: 'import', key: 'meta.tabImport' },
  ]
  const DIFF_PANEL_STYLE = {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
    minWidth: 0,
    padding: '8px',
    border: '.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
    borderRadius: 'var(--dsw-radius-sm, 8px)',
    background: 'var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,.06))',
  }
  const CLAMP_STYLE = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }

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

  /** @param {string} text @returns {number} UTF-8 byte length without Node buffers */
  function utf8Bytes(value) {
    try {
      return new TextEncoder().encode(value).length
    } catch {
      return value.length
    }
  }

  /** Download helper with URL cleanup on unmount (no leaked revoke timers). */
  function useDownload() {
    const timers = ACC.useRef([])
    ACC.useEffect(() => () => {
      for (const timer of timers.current) clearTimeout(timer)
      timers.current = []
    }, [])
    return ACC.useCallback((input) => {
      const blob = new Blob([input.text], { type: input.mime || 'application/json' })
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
    const label = state === 'done' ? props.t('meta.copied') : state === 'failed' ? props.t('meta.copyFailed') : props.label || props.t('meta.copy')
    return h(C.Btn, { tone: 'ghost', onClick: copy, title: label, ariaLabel: props.ariaLabel || label, style: { padding: '0 6px' } }, label)
  }

  /** Collapsible block with a real button header. */
  function Disclosure(props) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      h(
        'button',
        {
          type: 'button',
          onClick: props.onToggle,
          'aria-expanded': props.open,
          style: { display: 'flex', alignItems: 'center', gap: '6px', padding: 0, border: 0, background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', textAlign: 'left' },
        },
        h('span', { 'aria-hidden': 'true' }, props.open ? '▾' : '▸'),
        h('span', { className: 'acc-muted' }, props.label),
      ),
      props.open ? props.children : null,
    )
  }

  /** @param {string} text @param {string} name */
  function rawDiffLines(preview, t) {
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
    }
    const models = diff.models || { changed: false, fields: [] }
    if (models.changed) {
      for (const field of models.fields || []) {
        if (!field.changed) continue
        lines.push(`- ${t('meta.importModels')} ${field.field}: ${show(field.current)}`)
        lines.push(`+ ${t('meta.importModels')} ${field.field}: ${show(field.target)}`)
      }
    }
    if (lines.length === 0) lines.push(t('meta.importDiffEmpty'))
    return lines.join('\n')
  }

  /** One write target as a plain row (BLOCKED keeps the host's reason). */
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
        available: entry.available === true,
        code: String(entry.code || ''),
        reason: String(entry.reason || ''),
        hint: String(entry.hint || ''),
      })
    }
    return rows
  }

  /** A field row inside one diff column. */
  function diffField(label, value, t) {
    const text = value === null || value === undefined || value === '' ? '∅' : String(value)
    return h(
      'div',
      { key: label, style: { display: 'flex', gap: '6px', minWidth: 0, fontSize: '11px', lineHeight: '16px' } },
      h('span', { className: 'acc-muted', style: { flex: '0 0 auto' } }, `${label}:`),
      h('span', { className: 'acc-mono', style: { ...CLAMP_STYLE, wordBreak: 'break-word', overflowWrap: 'anywhere' }, title: text }, text),
    )
  }

  /** Field-level two-column diff for one changed preset. */
  function PresetDiff(props) {
    const { entry, t } = props
    const fields = Array.isArray(entry.fields) ? entry.fields : []
    const composition = entry.composition && entry.composition.changed === true ? entry.composition : null
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '6px' } },
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px' } },
        h('strong', { className: 'acc-mono', style: { fontSize: '12px' } }, String(entry.id)),
        entry.name ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, String(entry.name)) : null,
      ),
      h(
        'div',
        { className: 'acc-grid-2' },
        h(
          'div',
          { style: DIFF_PANEL_STYLE },
          h('div', { className: 'acc-section-title' }, t('meta.diffCurrent')),
          fields.length === 0 ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('common.none')) : fields.map((field) => diffField(field.field, field.current, t)),
          composition && Array.isArray(composition.removed) && composition.removed.length > 0
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '1px', marginTop: '4px' } },
                composition.removed.map((line) => h('span', { key: String(line.line), className: 'acc-mono', style: { fontSize: '11px', color: 'var(--acc-danger-text, #b42318)' } }, `- ${line.text}`)),
              )
            : null,
        ),
        h(
          'div',
          { style: DIFF_PANEL_STYLE },
          h('div', { className: 'acc-section-title' }, t('meta.diffTarget')),
          fields.length === 0 ? h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, t('common.none')) : fields.map((field) => diffField(field.field, field.target, t)),
          composition && Array.isArray(composition.added) && composition.added.length > 0
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '1px', marginTop: '4px' } },
                composition.added.map((line) => h('span', { key: String(line.line), className: 'acc-mono', style: { fontSize: '11px', color: 'var(--acc-success-text, #15803d)' } }, `+ ${line.text}`)),
              )
            : null,
        ),
      ),
      composition && composition.truncated ? h('div', { className: 'acc-muted', style: { fontSize: '11px' } }, t('meta.importDiffTruncated')) : null,
    )
  }

  /** @param {{ t: Function }} props */
  function AgentsView(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('meta.agents', {}, context), [])
    if (state.status === 'loading') return h(C.Loading, { label: t('common.loading') })
    if (state.status === 'error') return h(C.ErrorBox, { error: state.error, onRetry: state.reload, label: t('meta.loadFailed') })
    const data = state.data
    if (data.available === false) {
      return h(C.Empty, { title: t('meta.agentsUnavailable'), hint: String(data.reason || ''), action: h(C.Btn, { onClick: state.reload }, t('common.retry')) })
    }
    const agents = data.agents && data.agents.available === true ? data.agents.items : []
    const md = data.agentsMd || {}
    const models = data.models || {}
    const sessions = data.sessions || {}
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        {
          title: t('meta.agentsTitle'),
          subtitle: t('meta.agentsHint'),
          actions: h(
            'div',
            { className: 'acc-row' },
            h(C.Badge, { tone: 'neutral' }, t('meta.agentCount', { count: agents.length })),
            h(C.Btn, { tone: 'ghost', onClick: state.reload, icon: 'retry', ariaLabel: t('meta.refreshAgents') }, t('common.refresh')),
          ),
        },
        agents.length === 0
          ? h(C.Empty, { title: t('meta.noAgents'), hint: t('meta.noAgentsHint'), icon: 'inbox' })
          : h(
              'div',
              { className: 'acc-list' },
              agents.map((row) =>
                h(
                  'div',
                  { key: String(row.id), className: 'acc-list-item', style: { flexDirection: 'column', alignItems: 'stretch', gap: '4px', cursor: 'default' } },
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px' } },
                    h(
                      'strong',
                      { style: { minWidth: 0, ...CLAMP_STYLE } },
                      row.name && row.name.available === true && row.name.value ? String(row.name.value) : String(row.id),
                    ),
                    h(C.Badge, { tone: row.status === 'running' ? 'info' : 'neutral' }, row.status === 'running' ? t('meta.running') : row.status === 'idle' ? t('meta.idle') : String(row.status || t('common.unknown'))),
                    h('span', { className: 'acc-grow' }),
                    h('span', { className: 'acc-mono', style: { fontSize: '11px', ...CLAMP_STYLE, maxWidth: '120px' }, title: String(row.id) }, String(row.id)),
                  ),
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px', fontSize: '11px' } },
                    h(
                      'span',
                      { className: 'acc-muted' },
                      `${t('meta.agentPreset')} ${row.preset && row.preset.available === true ? String(row.preset.value) : t('common.unavailable')}`,
                    ),
                    h('span', { className: 'acc-muted', style: { ...CLAMP_STYLE } }, `${t('meta.agentModel')} ${modelText(row.model, t)}`),
                    h('span', { className: 'acc-muted' }, `${t('meta.agentSessions')} ${String(blockValue(row.sessions))} · ${t('meta.agentTools')} ${String(blockValue(row.toolCount))}`),
                  ),
                  (() => {
                    const agentsMd = row.agentsMd || {}
                    if (agentsMd.available === false) return h(C.Badge, { tone: 'warn', title: String(agentsMd.reason || '') }, t('common.unavailable'))
                    return h(
                      'div',
                      { className: 'acc-row', style: { gap: '6px' } },
                      h(C.Badge, { tone: agentsMd.present === true ? 'success' : 'neutral' }, `${t('meta.agentsMdPresent')}: ${agentsMd.present === true ? t('meta.yes') : t('meta.no')}`),
                      h(
                        C.Badge,
                        { tone: agentsMd.inChain === true ? 'success' : agentsMd.inChain === false ? 'neutral' : 'warn' },
                        `${t('meta.agentsMdInChain')}: ${agentsMd.inChain === true ? t('meta.yes') : agentsMd.inChain === false ? t('meta.no') : t('common.unknown')}`,
                      ),
                    )
                  })(),
                ),
              ),
            ),
        Array.isArray(data.notes) && data.notes.length > 0
          ? h(
              'div',
              { className: 'acc-muted', style: { fontSize: '11px', display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('span', null, t('meta.hostNotesFold')),
              ACC.l10n.raw(t('meta.rawHostText'), data.notes.join('\n')),
            )
          : null,
      ),
      h(
        C.Card,
        { title: t('meta.agentsMdTitle'), subtitle: t('meta.agentsMdHint') },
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
                  {
                    label: t('meta.basis'),
                    value: h(
                      'div',
                      { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                      h('span', null, ACC.l10n.host('meta.basisAgentsList', md.basis)),
                      ACC.l10n.raw(t('meta.rawHostText'), md.basis),
                    ),
                  },
                ],
              }),
              Array.isArray(md.files) && md.files.length > 0
                ? h(C.Table, {
                    columns: [
                      {
                        key: 'path',
                        label: t('common.path'),
                        render: (row) =>
                          h(
                            'div',
                            { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                            h('span', { className: 'acc-mono', style: { fontSize: '11px', ...CLAMP_STYLE, maxWidth: '190px' }, title: String(row.path) }, String(row.path)),
                            h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, `${String(row.scope || '—')} · ${t('meta.exists')} ${row.exists === true ? t('meta.yes') : t('meta.no')} · ${t('meta.agentsMdInChain')} ${row.inChain === true ? t('meta.yes') : row.inChain === false ? t('meta.no') : t('common.unknown')}`),
                          ),
                      },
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
        models.default && models.default.available === true && models.default.basis
          ? h(
              C.Notice,
              { tone: 'info' },
              ACC.l10n.host('meta.modelBasisGeneric', models.default.basis),
              ACC.l10n.raw(t('meta.rawHostText'), models.default.basis),
            )
          : null,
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
          ? h(C.ErrorBox, { error: state.error, label: t('meta.loadFailed'), onRetry: state.reload })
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
              h('h4', { className: 'acc-section-title' }, t('meta.presetComposition')),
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
              h('h4', { className: 'acc-section-title' }, t('meta.presetDocument')),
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
    if (data.available === false) {
      return h(C.Empty, { title: t('meta.presetsUnavailable'), hint: String(data.reason || ''), action: h(C.Btn, { onClick: state.reload }, t('common.retry')) })
    }
    const items = Array.isArray(data.items) ? data.items : []
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        {
          title: t('meta.presetsTitle'),
          subtitle: t('meta.presetsHint'),
          actions: h(
            'div',
            { className: 'acc-row' },
            h(C.Badge, { tone: 'neutral' }, t('meta.presetCount', { count: items.length })),
            h(C.Btn, { tone: 'ghost', onClick: state.reload, icon: 'retry', ariaLabel: t('meta.refreshPresets') }, t('common.refresh')),
          ),
        },
        items.length === 0
          ? h(C.Empty, { title: t('meta.noPresets'), hint: t('meta.noPresetsHint'), icon: 'inbox', action: h(C.Btn, { onClick: state.reload }, t('common.retry')) })
          : h(
              'div',
              { className: 'acc-list' },
              items.map((row) =>
                h(
                  'button',
                  {
                    key: String(row.id),
                    type: 'button',
                    className: 'acc-list-item',
                    'aria-haspopup': 'dialog',
                    'aria-label': `${t('meta.openPreset')}: ${String(row.name || row.id)}`,
                    title: t('meta.openPreset'),
                    onClick: () => setSelected(String(row.id)),
                    style: { flexDirection: 'column', alignItems: 'stretch', gap: '4px' },
                  },
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px' } },
                    h('span', { 'aria-hidden': 'true' }, '▸'),
                    h('strong', { style: { minWidth: 0, ...CLAMP_STYLE } }, String(row.name || row.id)),
                    row.isDefault === true ? h(C.Badge, { tone: 'info' }, t('meta.defaultBadge')) : null,
                    row.broken ? h(C.Badge, { tone: 'danger', title: String(row.broken) }, t('meta.broken')) : null,
                    h('span', { className: 'acc-grow' }),
                    h('span', { className: 'acc-mono', style: { fontSize: '11px', ...CLAMP_STYLE, maxWidth: '110px' }, title: String(row.id) }, String(row.id)),
                  ),
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px', fontSize: '11px' } },
                    h(
                      'span',
                      { className: 'acc-muted' },
                      row.composition && row.composition.available === true
                        ? `${t('meta.presetSource')} ${row.composition.rowCount} ${t('meta.rowsUnit')}`
                        : `${t('meta.presetSource')} ${t('common.unavailable')}`,
                    ),
                    h('span', { className: 'acc-muted', style: { ...CLAMP_STYLE } }, `${t('meta.presetModel')} ${modelText(row.model, t)}`),
                    h(
                      'span',
                      { className: 'acc-muted' },
                      `${t('meta.presetTools')} ${row.tools && row.tools.available === true ? String(row.tools.visible) : t('common.unavailable')} · ${t('meta.presetSessions')} ${String(blockValue(row.sessions))}`,
                    ),
                  ),
                ),
              ),
            ),
        h(C.Truncated, { truncated: data.truncated === true, label: `${t('meta.presetsTruncated')} ${data.total}` }),
        Array.isArray(data.notes) && data.notes.length > 0
          ? h(
              'div',
              { className: 'acc-muted', style: { fontSize: '11px', display: 'flex', flexDirection: 'column', gap: '2px' } },
              h('span', null, t('meta.hostNotesFold')),
              ACC.l10n.raw(t('meta.rawHostText'), data.notes.join('\n')),
            )
          : null,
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
    const [openRaw, setOpenRaw] = ACC.useState(false)
    const [downloaded, setDownloaded] = ACC.useState(false)
    const download = useDownload()

    const generate = () => {
      setBusy(true)
      setError(null)
      ACC.api('meta.export', {})
        .then((value) => setExported(value))
        .catch((failure) => setError(failure))
        .finally(() => setBusy(false))
    }

    const text = exported === null ? '' : JSON.stringify(exported, null, 2)
    const presetCount = exported !== null && Array.isArray(exported.presets) ? exported.presets.length : 0
    const agentCount = exported !== null && Array.isArray(exported.agents) ? exported.agents.length : 0
    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        { title: t('meta.exportTitle'), subtitle: t('meta.exportHint') },
        /* Stated before the button is pressed, not after. */
        h(C.Notice, { tone: 'info' }, t('meta.exportRedaction')),
        h(
          C.Toolbar,
          null,
          h(C.Btn, { tone: 'primary', onClick: generate, disabled: busy, icon: 'check' }, busy ? t('meta.exportGenerating') : t('meta.exportGenerate')),
          exported === null ? null : h(C.Btn, { onClick: () => { download({ filename: 'dcc-config-export.json', text }); setDownloaded(true) }, icon: 'check' }, downloaded ? t('meta.downloaded') : t('meta.exportDownload')),
          exported === null ? null : h(CopyButton, { text, t, label: t('meta.exportCopy') }),
          exported === null ? null : h(C.Btn, { tone: 'ghost', onClick: generate, disabled: busy }, t('common.refresh')),
        ),
        error === null ? null : h(C.ErrorBox, { error, label: t('meta.exportFailed'), onRetry: generate }),
        exported === null
          ? h(C.Empty, { title: t('meta.exportEmpty'), hint: t('meta.exportEmptyHint'), icon: 'check', action: h(C.Btn, { tone: 'primary', onClick: generate }, t('meta.exportGenerate')) })
          : h(
              'div',
              { style: STACK_STYLE, 'aria-live': 'polite' },
              h(C.Notice, { tone: 'success' }, t('meta.exportGenerated', { presets: presetCount, agents: agentCount, bytes: ACC.fmt.bytes(utf8Bytes(text)) })),
              Array.isArray(exported.warnings) && exported.warnings.length > 0
                ? h(C.Notice, { tone: 'warn' }, t('meta.exportWarningsFold'), ACC.l10n.raw(t('meta.rawHostText'), exported.warnings.join('\n')))
                : null,
              exported.truncated === true ? h(C.Notice, { tone: 'warn' }, String(exported.truncationReason || t('meta.exportTruncated'))) : null,
              h(C.KeyValues, {
                items: [
                  { label: t('meta.exportSchemaVersion'), value: String(exported.schemaVersion) },
                  { label: t('meta.exportedAt'), value: ACC.l10n.dateTime(exported.exportedAt, t) },
                  { label: t('meta.exportBytes'), value: ACC.fmt.bytes(utf8Bytes(text)) },
                  { label: t('meta.exportPresets'), value: String(presetCount) },
                  { label: t('meta.exportAgents'), value: String(agentCount) },
                ],
              }),
              h(
                Disclosure,
                { open: openRaw, onToggle: () => setOpenRaw((value) => !value), label: t('meta.exportShowJson') },
                h(C.Code, { text }),
              ),
            ),
      ),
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
    const [openRaw, setOpenRaw] = ACC.useState(false)
    const textRef = ACC.useRef(null)

    const parse = () => {
      try {
        return { document: JSON.parse(text) }
      } catch (parseError) {
        return { error: Object.assign(new Error(String(parseError.message || parseError)), { code: 'invalid_json' }) }
      }
    }

    const runPreview = () => {
      setError(null)
      setApplied(null)
      const parsed = parse()
      if (parsed.error) {
        setPreview(null)
        setError(parsed.error)
        return
      }
      setBusy(true)
      ACC.api('meta.importPreview', { document: parsed.document })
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
      const parsed = parse()
      if (parsed.error) {
        setBusy(false)
        setError(parsed.error)
        return
      }
      ACC.api('meta.importApply', { document: parsed.document, confirm: true })
        .then((value) => setApplied(value))
        .catch((failure) => setError(failure))
        .finally(() => setBusy(false))
    }

    const writeRows = preview === null ? [] : writeabilityRows(preview.writeability, t)
    const blocked = writeRows.filter((row) => !row.available)
    const canApply = preview !== null && preview.applySupported && preview.applySupported.pluginState === true
    const diff = preview === null ? {} : preview.diff || {}
    const changedPresets = diff.presets && Array.isArray(diff.presets.modified) ? diff.presets.modified : []
    const addedPresets = diff.presets && Array.isArray(diff.presets.added) ? diff.presets.added : []
    const removedPresets = diff.presets && Array.isArray(diff.presets.removed) ? diff.presets.removed : []
    const models = diff.models && diff.models.changed === true ? diff.models : null

    return h(
      'div',
      { style: STACK_STYLE },
      h(
        C.Card,
        { title: t('meta.importTitle'), subtitle: t('meta.importHint') },
        h(C.Notice, { tone: 'warn' }, t('meta.importLimits')),
        h(
          'div',
          { className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-meta-import' }, t('meta.importDocument')),
          h('textarea', {
            id: 'acc-meta-import',
            ref: textRef,
            className: 'acc-textarea',
            value: text,
            placeholder: t('meta.importPlaceholder'),
            onChange: (event) => setText(event.target.value),
            'aria-invalid': error !== null && error.code === 'invalid_json' ? 'true' : undefined,
            'aria-describedby': 'acc-meta-import-hint',
            spellCheck: false,
          }),
          h('span', { id: 'acc-meta-import-hint', className: 'acc-muted', style: { fontSize: '11px' } }, t('meta.importBytesHint', { bytes: ACC.fmt.bytes(utf8Bytes(text)) })),
        ),
        h(
          C.Toolbar,
          null,
          h(C.Btn, { tone: 'primary', onClick: runPreview, disabled: busy || text.trim().length === 0, icon: 'check' }, busy ? t('common.loading') : t('meta.importPreview')),
          text.length === 0
            ? null
            : h(C.Btn, { tone: 'ghost', onClick: () => { setText(''); setPreview(null); setError(null); setApplied(null) } }, t('meta.importClear')),
        ),
        error === null ? null : h(C.ErrorBox, { error, label: error.code === 'invalid_json' ? t('meta.importParseFailed') : t('meta.loadFailed'), onRetry: error.code === 'invalid_json' ? undefined : runPreview }),
      ),
      preview === null
        ? null
        : h(
            C.Card,
            { title: t('meta.importDiffTitle'), subtitle: t('meta.importDiffHint') },
            h(C.KeyValues, {
              items: [
                {
                  label: t('meta.importSummary'),
                  value: t('meta.importSummaryValue', {
                    added: addedPresets.length,
                    removed: removedPresets.length,
                    changed: changedPresets.length,
                    unchanged: String(diff.presets && diff.presets.unchanged !== undefined ? diff.presets.unchanged : '—'),
                  }),
                },
                { label: t('meta.exportSchemaVersion'), value: String(preview.documentSummary ? preview.documentSummary.schemaVersion : '—') },
                { label: t('meta.exportedAt'), value: preview.documentSummary && preview.documentSummary.exportedAt ? ACC.l10n.dateTime(preview.documentSummary.exportedAt, t) : '—' },
                { label: t('meta.importModels'), value: models === null ? t('meta.importUnchangedValue') : t('meta.importChangedValue') },
              ],
            }),
            addedPresets.length > 0
              ? h(
                  'div',
                  { className: 'acc-row', style: { gap: '6px' } },
                  h(C.Badge, { tone: 'success' }, t('meta.importAdded')),
                  addedPresets.map((entry) => h(C.Badge, { key: String(entry.id), tone: 'success', title: String(entry.id) }, String(entry.name || entry.id))),
                )
              : null,
            removedPresets.length > 0
              ? h(
                  'div',
                  { className: 'acc-row', style: { gap: '6px' } },
                  h(C.Badge, { tone: 'danger' }, t('meta.importRemoved')),
                  removedPresets.map((entry) => h(C.Badge, { key: String(entry.id), tone: 'danger', title: String(entry.id) }, String(entry.name || entry.id))),
                )
              : null,
            changedPresets.length === 0 && models === null && addedPresets.length === 0 && removedPresets.length === 0
              ? h(C.Notice, { tone: 'success' }, t('meta.importDiffEmpty'))
              : h(
                  'div',
                  { style: STACK_STYLE },
                  changedPresets.length > 0 ? h('h4', { className: 'acc-section-title' }, t('meta.importModifiedTitle', { count: changedPresets.length })) : null,
                  changedPresets.map((entry) => h(PresetDiff, { key: String(entry.id), entry, t })),
                  models === null
                    ? null
                    : h(
                        'div',
                        { style: STACK_STYLE },
                        h('h4', { className: 'acc-section-title' }, t('meta.importModels')),
                        h(
                          'div',
                          { className: 'acc-grid-2' },
                          h('div', { style: DIFF_PANEL_STYLE }, h('div', { className: 'acc-section-title' }, t('meta.diffCurrent')), (models.fields || []).filter((field) => field.changed).map((field) => diffField(field.field, field.current, t))),
                          h('div', { style: DIFF_PANEL_STYLE }, h('div', { className: 'acc-section-title' }, t('meta.diffTarget')), (models.fields || []).filter((field) => field.changed).map((field) => diffField(field.field, field.target, t))),
                        ),
                      ),
                ),
            h(
              Disclosure,
              { open: openRaw, onToggle: () => setOpenRaw((value) => !value), label: t('meta.importRawDiffToggle') },
              h(C.Code, { text: rawDiffLines(preview, t) }),
            ),
            h('h4', { className: 'acc-section-title' }, t('meta.importWriteability')),
            blocked.length > 0
              ? h(C.Notice, { tone: 'danger' }, h('div', null, h('strong', null, t('meta.blockedTitle'))), h('div', null, t('meta.blockedBody')))
              : null,
            h(
              'div',
              { className: 'acc-list' },
              writeRows.map((row) =>
                h(
                  'div',
                  { key: row.key, className: 'acc-list-item', style: { flexDirection: 'column', alignItems: 'stretch', gap: '2px', cursor: 'default' } },
                  h(
                    'div',
                    { className: 'acc-row', style: { gap: '6px' } },
                    h('strong', { style: { fontSize: '12px' } }, row.target),
                    h(C.Badge, { tone: row.available ? 'success' : row.code === 'not_applied' ? 'warn' : 'danger' }, row.available ? t('meta.importWritable') : row.code === 'not_applied' ? t('meta.importNotApplied') : t('meta.importBlocked')),
                  ),
                  row.reason ? h('span', { className: 'acc-muted', style: { fontSize: '11px', wordBreak: 'break-word' } }, row.reason) : null,
                  row.hint ? h('span', { className: 'acc-muted', style: { fontSize: '11px', wordBreak: 'break-word' } }, row.hint) : null,
                ),
              ),
            ),
            h(
              C.Toolbar,
              null,
              h(C.Btn, { tone: 'primary', onClick: () => setConfirmOpen(true), disabled: busy || !canApply, icon: 'check' }, t('meta.importApply')),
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
                {
                  label: t('meta.importRollback'),
                  value: h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
                    h('span', null, ACC.l10n.host('meta.rollbackGeneric', applied.rollback ? applied.rollback.reason : '')),
                    ACC.l10n.raw(t('meta.rawHostText'), applied.rollback ? applied.rollback.reason : ''),
                  ),
                },
              ],
            }),
            applied.hostConfig && applied.hostConfig.available === false ? h(C.Notice, { tone: 'danger' }, `${t('meta.importBlockedNotice')} ${String(applied.hostConfig.reason || '')}`) : null,
            applied.models && applied.models.available === false ? h(C.Notice, { tone: 'warn' }, String(applied.models.reason || '')) : null,
            applied.agents && applied.agents.available === false ? h(C.Notice, { tone: 'warn' }, String(applied.agents.reason || '')) : null,
          ),
      confirmOpen
        ? h(
            C.Modal,
            {
              title: t('meta.importConfirmTitle'),
              onClose: () => setConfirmOpen(false),
              footer: h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'flex-end' } },
                h(C.Btn, { tone: 'ghost', onClick: () => setConfirmOpen(false) }, t('common.cancel')),
                h(C.Btn, { tone: 'primary', onClick: runApply }, t('meta.importApplyCta')),
              ),
            },
            h(C.Notice, { tone: 'warn' }, t('meta.importConfirmBody')),
            h(C.Notice, { tone: 'danger' }, h('div', null, h('strong', null, t('meta.blockedTitle')), h('div', null, t('meta.blockedBody')))),
            h(C.Notice, { tone: 'info' }, t('meta.importRollbackHint')),
          )
        : null,
    )
  }

  /** @param {{ t: Function, navigate: Function }} props */
  function MetaPage(props) {
    const t = props.t
    const [tab, setTab] = ACC.useState('agents')
    const tabRefs = ACC.useRef({})
    const move = (delta) => {
      const index = TABS.findIndex((entry) => entry.id === tab)
      const next = TABS[(index + delta + TABS.length) % TABS.length]
      setTab(next.id)
      const node = tabRefs.current[next.id]
      if (node && typeof node.focus === 'function') node.focus()
    }
    return h(
      'div',
      { style: PAGE_STYLE },
      h(
        'div',
        { className: 'acc-tabs', role: 'tablist', 'aria-label': t('meta.tabsLabel') },
        TABS.map((entry) =>
          h(
            'button',
            {
              key: entry.id,
              ref: (node) => { tabRefs.current[entry.id] = node },
              type: 'button',
              role: 'tab',
              id: `acc-meta-tab-${entry.id}`,
              'aria-selected': tab === entry.id,
              'aria-controls': `acc-meta-panel-${entry.id}`,
              tabIndex: tab === entry.id ? 0 : -1,
              className: `acc-tab${tab === entry.id ? ' is-active' : ''}`,
              onClick: () => setTab(entry.id),
              onKeyDown: (event) => {
                if (event.key === 'ArrowRight') { event.preventDefault(); move(1) }
                else if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1) }
                else if (event.key === 'Home') { event.preventDefault(); setTab(TABS[0].id) }
                else if (event.key === 'End') { event.preventDefault(); setTab(TABS[TABS.length - 1].id) }
              },
            },
            t(entry.key),
          ),
        ),
      ),
      h(
        'div',
        { role: 'tabpanel', id: `acc-meta-panel-${tab}`, 'aria-labelledby': `acc-meta-tab-${tab}` },
        tab === 'agents'
          ? h(AgentsView, { t })
          : tab === 'presets'
            ? h(PresetsView, { t })
            : tab === 'export'
              ? h(ExportView, { t })
              : h(ImportView, { t }),
      ),
    )
  }

  ACC.registerPage({
    id: 'meta',
    titleKey: 'nav.meta',
    order: 60,
    group: 'insight',
    render: (props) => h(MetaPage, props),
  })
})()
