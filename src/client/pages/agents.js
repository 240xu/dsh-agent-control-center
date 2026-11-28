/* AGENTS.md editor page — instruction-chain list on the left, editor on the
 * right, validation report and backup history below.
 *
 * The page owns no transport: every read/write goes through ACC.api, which is
 * the document-relative POST channel of this plugin. Colors use only the
 * host's semantic `--dsw-alias-*` aliases (dark mode is covered by the host
 * redefining the same names). The settings content column already scrolls, so
 * this page only lays out vertical rhythm — no height:100%/overflow:auto here. */
(function agentsPage() {
  /** Host theme tokens actually present in the shell (COMPAT-CLIENT §4.2). */
  const V = {
    label: 'var(--dsw-alias-label-primary, #0f1115)',
    secondary: 'var(--dsw-alias-label-secondary, #61666b)',
    tertiary: 'var(--dsw-alias-label-tertiary, #81858c)',
    cardFill: 'var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, #fff))',
    cardStroke: 'var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2, rgba(0, 0, 0, .16)))',
    border: 'var(--dsw-alias-border-l2, rgba(0, 0, 0, .12))',
    layer1: 'var(--dsw-alias-bg-layer-1, #fff)',
    hover: 'var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06))',
    business: 'var(--dsw-alias-state-business-primary, #4176e6)',
    error: 'var(--dsw-alias-state-error-primary, #ec1313)',
    warn: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
    success: 'var(--dsw-alias-state-success-primary, #22c55e)',
    radiusSm: 'var(--dsw-radius-sm, 8px)',
    radiusMd: 'var(--dsw-radius-md, 12px)',
    mono: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    font: 'var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif)',
  }

  const S = {
    root: {
      display: 'flex',
      flexDirection: 'column',
      gap: 16,
      padding: '8px 0',
      color: V.label,
      fontFamily: V.font,
      fontSize: 13,
      lineHeight: '22px',
    },
    split: { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start' },
    list: {
      flex: '0 0 232px',
      minWidth: 180,
      display: 'flex',
      flexDirection: 'column',
      gap: 4,
      maxHeight: 420,
      overflow: 'auto',
      paddingRight: 2,
    },
    editorColumn: { flex: '1 1 420px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8 },
    rowButton: (active) => ({
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'stretch',
      gap: 2,
      width: '100%',
      padding: '6px 8px',
      textAlign: 'left',
      font: 'inherit',
      color: 'inherit',
      cursor: 'pointer',
      borderRadius: V.radiusSm,
      border: `0.5px solid ${active ? V.business : 'transparent'}`,
      background: active ? V.hover : 'transparent',
    }),
    metaRow: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', fontSize: 12, color: V.secondary },
    textarea: {
      width: '100%',
      minHeight: 320,
      padding: 10,
      boxSizing: 'border-box',
      borderRadius: V.radiusSm,
      border: `0.5px solid ${V.border}`,
      background: V.layer1,
      color: V.label,
      fontFamily: V.mono,
      fontSize: 12,
      lineHeight: '18px',
      tabSize: 2,
      resize: 'vertical',
      whiteSpace: 'pre',
      overflowWrap: 'normal',
      overflowX: 'auto',
    },
    issueRow: {
      display: 'flex',
      flexDirection: 'column',
      gap: 2,
      width: '100%',
      padding: '6px 8px',
      textAlign: 'left',
      font: 'inherit',
      color: 'inherit',
      cursor: 'pointer',
      borderRadius: V.radiusSm,
      border: `0.5px solid ${V.border}`,
      background: 'transparent',
    },
    sectionTitle: { margin: 0, fontSize: 13, fontWeight: 600, color: V.label },
    label: { fontSize: 12, color: V.secondary },
    monoText: { fontFamily: V.mono, fontSize: 11, color: V.secondary },
  }

  /** @param {{ tone?: 'neutral' | 'info' | 'warn' | 'error' | 'success', children?: unknown, title?: string }} props */
  function Tag(props) {
    const tone = props.tone || 'neutral'
    const color = tone === 'error' ? V.error
      : tone === 'warn' ? V.warn
        : tone === 'success' ? V.success
          : tone === 'info' ? V.business
            : V.tertiary
    return h(
      'span',
      {
        title: props.title,
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          padding: '0 6px',
          borderRadius: 999,
          border: `0.5px solid ${color}`,
          color,
          fontSize: 11,
          lineHeight: '18px',
          whiteSpace: 'nowrap',
        },
      },
      props.children,
    )
  }

  /** @param {{ tone?: 'error' | 'warn' | 'info' | 'success', children?: unknown }} props */
  function Notice(props) {
    const color = props.tone === 'error' ? V.error : props.tone === 'warn' ? V.warn : props.tone === 'success' ? V.success : V.business
    return h(
      'div',
      {
        role: props.tone === 'error' ? 'alert' : 'status',
        style: {
          border: `0.5px solid ${color}`,
          borderRadius: V.radiusSm,
          padding: '8px 10px',
          color,
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          fontSize: 12,
        },
      },
      props.children,
    )
  }

  /** @param {(key: string, values?: Record<string, string | number>) => string} t @param {string} source */
  function sourceLabel(t, source) {
    if (source === 'user-global') return t('agents.sourceUserGlobal')
    if (source === 'agents-home') return t('agents.sourceAgentsHome')
    if (source === 'project-local') return t('agents.sourceProjectLocal')
    return t('agents.sourceProject')
  }

  /** @param {(key: string, values?: Record<string, string | number>) => string} t @param {number | null} maxBytes @param {string} source */
  function budgetText(t, maxBytes, source) {
    if (maxBytes === null || maxBytes === undefined) return t('agents.budgetUnknown')
    return `${ACC.fmt.num(maxBytes)} ${t('common.bytes')}`
  }

  /** @param {(key: string, values?: Record<string, string | number>) => string} t @param {string} source */
  function budgetSourceText(t, source) {
    if (source === 'config-editor') return t('agents.budgetSourceConfigEditor')
    if (source === 'profile-file') return t('agents.budgetSourceProfileFile')
    return t('agents.budgetSourceUnknown')
  }

  /** @param {string} code @returns {{ tone: 'error' | 'warn' | 'info' | 'success' | 'neutral', key: string }} */
  function severityStyle(code) {
    if (code === 'error') return { tone: 'error', key: 'agents.severityError' }
    if (code === 'warn') return { tone: 'warn', key: 'agents.severityWarn' }
    return { tone: 'info', key: 'agents.severityInfo' }
  }

  /**
   * One row in the instruction-file list.
   * @param {{ item: any, active: boolean, onSelect: Function, t: Function }} props
   */
  function FileRow(props) {
    const item = props.item
    const badges = []
    if (item.available !== true) {
      badges.push(h(Tag, { key: 'unavailable', title: item.reason }, props.t('agents.unavailableFile')))
    } else {
      if (item.deduped === true) badges.push(h(Tag, { key: 'deduped', title: props.t('agents.dedupedBy', { path: item.dedupedBy || '' }) }, props.t('agents.deduped')))
      if (item.budgetOmitted === true) badges.push(h(Tag, { key: 'omitted', tone: 'warn' }, props.t('agents.omitted')))
      if (item.truncated === true) badges.push(h(Tag, { key: 'truncated', tone: 'warn' }, props.t('agents.truncatedBadge')))
    }
    return h(
      'button',
      {
        type: 'button',
        onClick: () => props.onSelect(item),
        style: S.rowButton(props.active),
        'aria-current': props.active ? 'true' : undefined,
      },
      h(
        'span',
        { style: { display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'space-between' } },
        h('span', { style: { fontFamily: V.mono, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, item.displayPath),
        h(Tag, { tone: item.source === 'user-global' || item.source === 'agents-home' ? 'info' : 'neutral' }, sourceLabel(props.t, item.source)),
      ),
      h(
        'span',
        { style: { ...S.monoText, display: 'flex', gap: 8, flexWrap: 'wrap' } },
        item.bytes === null || item.bytes === undefined ? props.t('agents.unknown') : ACC.fmt.bytes(item.bytes),
        item.mtimeMs ? ACC.fmt.relTime(item.mtimeMs) : props.t('agents.unknown'),
      ),
      badges.length > 0 ? h('span', { style: { display: 'flex', gap: 4, flexWrap: 'wrap' } }, badges) : null,
    )
  }

  /** @param {{ chain: any, t: Function, onReload: Function }} props */
  function ChainHeader(props) {
    const chain = props.chain
    const sourceKey = chain.cwdSource === 'session' ? 'agents.cwdSourceSession'
      : chain.cwdSource === 'working-directory-default' ? 'agents.cwdSourceDefault' : 'agents.cwdSourceProcess'
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
        h('h3', { style: S.sectionTitle }, props.t('agents.chain')),
        h(C.Btn, { tone: 'ghost', onClick: props.onReload }, props.t('agents.refreshChain')),
      ),
      h(
        'div',
        { style: S.metaRow },
        h('span', null, `${props.t('agents.cwd')}:`),
        h('span', { style: S.monoText }, chain.cwd),
        h(Tag, { tone: 'neutral' }, props.t(sourceKey)),
        h('span', null, `${props.t('agents.projectRoot')}:`),
        h('span', { style: S.monoText }, chain.projectRoot),
      ),
      h(
        'div',
        { style: S.metaRow },
        h('span', null, `${props.t('agents.budget')}:`),
        h('span', { style: S.monoText }, budgetText(props.t, chain.budget.maxBytes, chain.budget.source)),
        h(Tag, { tone: chain.budget.maxBytes === null ? 'warn' : 'success' }, budgetSourceText(props.t, chain.budget.source)),
        h('span', null, `${props.t('agents.bytes')}:`),
        h('span', { style: S.monoText }, `${ACC.fmt.bytes(chain.chains.userGlobal.bytes)} + ${ACC.fmt.bytes(chain.chains.project.bytes)}`),
      ),
      Array.isArray(chain.warnings) && chain.warnings.length > 0
        ? h(Notice, { tone: 'warn' }, chain.warnings.map((warning, index) => h('div', { key: String(index) }, warning)))
        : null,
    )
  }

  /**
   * @param {{ doc: any, t: Function, dirty: boolean, busy: string, conflict: any,
   *   notice: any, error: any, onSave: Function, onForce: Function, onRevert: Function,
   *   onReload: Function, onViewDiff: Function, onClearConflict: Function,
   *   editorRef: any, onEditorChange: Function, onTabKey: Function }} props
   */
  function EditorPane(props) {
    const doc = props.doc
    const eolKey = doc.eol === 'crlf' ? 'agents.eolCrlf' : doc.eol === 'mixed' ? 'agents.eolMixed' : doc.eol === 'none' ? 'agents.eolNone' : 'agents.eolLf'
    const busy = props.busy
    return h(
      'div',
      { style: S.editorColumn },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
        h('h3', { style: S.sectionTitle }, props.t('agents.editor')),
        h(
          'div',
          { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
          h(C.Btn, { tone: 'primary', onClick: props.onSave, disabled: busy === 'save' || !props.dirty }, busy === 'save' ? props.t('agents.saving') : props.t('agents.save')),
          h(C.Btn, { onClick: props.onRevert, disabled: !props.dirty || busy === 'save' }, props.t('agents.revert')),
          h(C.Btn, { onClick: props.onReload, disabled: busy === 'save' }, props.t('agents.reload')),
        ),
      ),
      h(
        'div',
        { style: S.metaRow },
        h('span', { style: S.monoText }, doc.displayPath),
        h(Tag, { tone: doc.bom ? 'warn' : 'neutral' }, doc.bom ? props.t('agents.encodingBom') : props.t('agents.encodingUtf8')),
        h(Tag, { tone: doc.eol === 'mixed' ? 'warn' : 'neutral' }, props.t(eolKey)),
        h('span', null, `${props.t('agents.lineCount')}: ${ACC.fmt.num(doc.lineCount)}`),
        h('span', null, `${props.t('agents.charCount')}: ${ACC.fmt.num(doc.charCount)}`),
        h('span', null, `${props.t('agents.bytes')}: ${ACC.fmt.bytes(doc.bytes)}`),
        h('span', null, `${props.t('agents.trailingNewline')}: ${doc.endsWithNewline ? props.t('agents.hasTrailing') : props.t('agents.noTrailing')}`),
        h(Tag, { tone: doc.guard === 'hash-only' ? 'warn' : 'success' }, doc.guard === 'hash-only' ? props.t('agents.guardHashOnly') : props.t('agents.guardHostVersion')),
        props.dirty ? h(Tag, { tone: 'warn' }, props.t('agents.dirty')) : h(Tag, { tone: 'neutral' }, props.t('agents.clean')),
      ),
      props.conflict !== null
        ? h(
          Notice,
          { tone: 'error' },
          h('div', { style: { fontWeight: 600 } }, props.t('agents.conflictTitle')),
          h('div', null, props.t('agents.conflictHint')),
          props.conflict.detail ? h('div', { style: S.monoText }, props.t('agents.conflictDetail', { detail: String(props.conflict.detail) })) : null,
          h(
            'div',
            { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(C.Btn, { onClick: props.onReloadDisk }, props.t('agents.reloadDisk')),
            h(C.Btn, { tone: 'danger', onClick: props.onForce }, props.t('agents.overwrite')),
            h(C.Btn, { tone: 'ghost', onClick: props.onViewDiff }, props.t('agents.viewDiff')),
            h(C.Btn, { tone: 'ghost', onClick: props.onClearConflict }, props.t('common.cancel')),
          ),
        )
        : null,
      props.error !== null ? h(Notice, { tone: 'error' }, `${props.t('agents.saveFailed')}: ${props.error.code || 'error'} · ${props.error.message || props.error}`) : null,
      props.notice !== null ? h(Notice, { tone: 'success' }, props.notice) : null,
      h('textarea', {
        key: `${doc.path}:${doc.hash}:${props.editorEpoch}`,
        ref: props.editorRef,
        defaultValue: doc.text,
        onChange: props.onEditorChange,
        onKeyDown: props.onTabKey,
        spellCheck: false,
        wrap: 'off',
        'aria-label': props.t('agents.editor'),
        style: S.textarea,
      }),
      h('div', { style: S.monoText }, props.t('agents.tabHint')),
    )
  }

  /** @param {{ report: any, t: Function, onGoto: Function, onToggleIgnore: Function, busy: boolean }} props */
  function ValidationPanel(props) {
    const report = props.report
    const groups = [
      { key: 'deterministic', tone: 'error', title: props.t('agents.deterministic'), items: report.deterministic || [] },
      { key: 'analysis', tone: 'warn', title: props.t('agents.analysis'), items: report.analysis || [] },
    ]
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
        h('h3', { style: S.sectionTitle }, props.t('agents.validation')),
        h(
          'div',
          { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
          h(Tag, { tone: report.counts.error > 0 ? 'error' : 'neutral' }, `${props.t('agents.severityError')} ${report.counts.error}`),
          h(Tag, { tone: report.counts.warn > 0 ? 'warn' : 'neutral' }, `${props.t('agents.severityWarn')} ${report.counts.warn}`),
          h(Tag, { tone: 'neutral' }, `${props.t('agents.severityInfo')} ${report.counts.info}`),
          report.counts.ignored > 0 ? h(Tag, { tone: 'neutral' }, `${props.t('agents.ignoredBadge')} ${report.counts.ignored}`) : null,
        ),
      ),
      h(
        'div',
        { style: S.metaRow },
        h('span', null, props.t('agents.checkedFiles', { count: report.items.length > 0 ? new Set(report.items.map((item) => item.file)).size : 0 })),
        h('span', null, `${props.t('agents.budget')}: ${report.budget.maxBytes === null ? props.t('agents.unknown') : ACC.fmt.bytes(report.budget.maxBytes)}`),
        report.budget.overBudget ? h(Tag, { tone: 'error' }, props.t('agents.omitted')) : null,
      ),
      report.note ? h(Notice, { tone: 'info' }, report.note) : null,
      report.items.length === 0 ? h(C.Notice, { tone: 'success' }, props.t('agents.noIssues')) : null,
      groups.map((group) => h(
        'div',
        { key: group.key, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h(
          'div',
          { style: { ...S.label, fontWeight: 600 } },
          group.title,
          group.key === 'analysis' ? ` · ${props.t('agents.manualCheck')}` : '',
        ),
        group.items.length === 0
          ? h('div', { style: S.monoText }, props.t('agents.noIssues'))
          : group.items.map((issue) => h(
            'div',
            {
              key: issue.fingerprint,
              style: { ...S.issueRow, opacity: issue.ignored ? 0.55 : 1, cursor: 'default' },
            },
            h(
              'div',
              { style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
              h(Tag, { tone: severityStyle(issue.severity).tone }, props.t(severityStyle(issue.severity).key)),
              h('span', { style: S.monoText }, `${props.t('agents.line')} ${issue.line}${issue.lineEnd && issue.lineEnd !== issue.line ? `–${issue.lineEnd}` : ''}`),
              h('span', { style: S.monoText }, String(issue.rule || issue.type || '')),
              issue.ignored ? h(Tag, { tone: 'neutral' }, props.t('agents.ignoredBadge')) : null,
              h(
                'span',
                { style: { display: 'flex', gap: 6, marginLeft: 'auto' } },
                h(C.Btn, { tone: 'ghost', onClick: () => props.onGoto(issue.line), title: props.t('agents.gotoLine', { line: issue.line }) }, `↦ ${issue.line}`),
                h(
                  C.Btn,
                  {
                    tone: 'ghost',
                    disabled: props.busy,
                    onClick: () => props.onToggleIgnore(issue),
                  },
                  issue.ignored ? props.t('agents.unignore') : props.t('agents.ignore'),
                ),
              ),
            ),
            h('div', null, String(issue.reason || '')),
            issue.fix ? h('div', { style: S.monoText }, `${props.t('agents.fix')}: ${String(issue.fix)}`) : null,
          )),
      )),
    )
  }

  /** @param {{ backups: any, t: Function, onRestore: Function, onDiff: Function, busy: boolean }} props */
  function BackupsPanel(props) {
    const backups = props.backups
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      h('h3', { style: S.sectionTitle }, props.t('agents.backupsTitle')),
      backups.items.length === 0
        ? h(C.Empty, { title: props.t('agents.noBackups'), hint: props.t('agents.noBackupsHint') })
        : h(C.Table, {
          columns: [
            { key: 'createdAt', label: props.t('agents.backupTime'), render: (row) => ACC.fmt.dateTime(row.createdAt) },
            { key: 'bytes', label: props.t('agents.backupBytes'), align: 'right', render: (row) => ACC.fmt.bytes(row.bytes) },
            { key: 'hash', label: props.t('agents.hash'), render: (row) => h('span', { style: S.monoText, title: row.hash }, String(row.hash || '').slice(0, 12)) },
            { key: 'note', label: props.t('agents.backupNote'), render: (row) => (row.note ? String(row.note) : '—') },
            {
              key: 'actions',
              label: '',
              render: (row) => h(
                'span',
                { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h(C.Btn, { tone: 'ghost', onClick: () => props.onDiff(row) }, props.t('agents.backupDiff')),
                h(C.Btn, { tone: 'danger', disabled: props.busy, onClick: () => props.onRestore(row) }, props.t('agents.restore')),
              ),
            },
          ],
          rows: backups.items,
          rowKey: 'name',
        }),
    )
  }

  /** @param {{ title: string, text: string, onClose: Function, t: Function }} props */
  function DiffModal(props) {
    return h(
      C.Modal,
      { title: props.title, onClose: props.onClose },
      h(C.Code, { text: props.text }),
    )
  }

  /** @param {{ backup: any, onClose: Function, onConfirm: Function, busy: boolean, t: Function }} props */
  function RestoreModal(props) {
    return h(
      C.Modal,
      { title: props.t('agents.restoreConfirmTitle'), onClose: props.onClose },
      h('div', null, props.t('agents.restoreConfirmBody', { name: String(props.backup.name) })),
      h(Notice, { tone: 'warn' }, props.t('agents.restoreConfirmDanger')),
      h(
        'div',
        { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
        h(C.Btn, { onClick: props.onClose }, props.t('common.cancel')),
        h(C.Btn, { tone: 'danger', disabled: props.busy, onClick: props.onConfirm }, props.busy ? props.t('agents.restoring') : props.t('agents.restore')),
      ),
    )
  }

  /** @param {{ t: Function }} props */
  function AgentsPage(props) {
    const t = props.t
    const [reloadKey, setReloadKey] = useState(0)
    const [selectedPath, setSelectedPath] = useState('')
    const [dirty, setDirty] = useState(false)
    const [busy, setBusy] = useState('')
    const [notice, setNotice] = useState(null)
    const [error, setError] = useState(null)
    const [conflict, setConflict] = useState(null)
    const [diffModal, setDiffModal] = useState(null)
    const [restoreTarget, setRestoreTarget] = useState(null)
    const [editorEpoch, setEditorEpoch] = useState(0)
    const [validationKey, setValidationKey] = useState(0)
    const editorRef = useRef(null)

    const chain = ACC.useAsync((context) => ACC.api('agents.files', { limit: 200 }, context), [reloadKey])
    const chainData = chain.status === 'ready' ? chain.data : null
    const items = chainData && Array.isArray(chainData.items) ? chainData.items : []
    const readable = items.filter((item) => item.available === true)

    useEffect(() => {
      if (readable.length === 0) {
        if (selectedPath !== '') setSelectedPath('')
        return
      }
      if (readable.some((item) => item.path === selectedPath)) return
      setSelectedPath(readable[0].path)
      setDirty(false)
    }, [chainData, selectedPath])

    const doc = ACC.useAsync(
      async (context) => {
        if (selectedPath === '') return null
        return ACC.api('agents.read', { path: selectedPath }, context)
      },
      [selectedPath, reloadKey],
    )
    const docData = doc.status === 'ready' ? doc.data : null

    const report = ACC.useAsync(
      async (context) => {
        const params = selectedPath === '' ? {} : { path: selectedPath }
        return ACC.api('agents.validate', params, context)
      },
      [selectedPath, reloadKey, validationKey],
    )
    const reportData = report.status === 'ready' ? report.data : null

    const backups = ACC.useAsync(
      async (context) => {
        if (selectedPath === '') return null
        return ACC.api('agents.backups', { path: selectedPath }, context)
      },
      [selectedPath, reloadKey],
    )
    const backupsData = backups.status === 'ready' ? backups.data : null

    const reloadAll = useCallback(() => {
      setReloadKey((value) => value + 1)
      setValidationKey((value) => value + 1)
    }, [])

    const reloadDocument = useCallback(() => {
      setConflict(null)
      setError(null)
      setDirty(false)
      setEditorEpoch((value) => value + 1)
      setReloadKey((value) => value + 1)
      setValidationKey((value) => value + 1)
    }, [])

    function onEditorChange(event) {
      if (docData === null) return
      setDirty(event.target.value !== docData.text)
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
      if (docData !== null) setDirty(element.value !== docData.text)
    }

    async function doSave(force) {
      if (docData === null || editorRef.current === null) return
      const content = editorRef.current.value
      setBusy('save')
      setConflict(null)
      setError(null)
      setNotice(null)
      try {
        const saved = await ACC.api('agents.save', {
          path: docData.path,
          content,
          expectedHash: docData.hash,
          ...(force ? { force: true } : {}),
        })
        setDirty(false)
        setNotice(force ? t('agents.forceSavedOk', { name: String(saved.backup.name) }) : t('agents.savedOk', { name: String(saved.backup.name) }))
        setEditorEpoch((value) => value + 1)
        reloadAll()
      } catch (failure) {
        if (failure && failure.code === 'conflict') {
          setConflict({ message: failure.message, detail: failure.hint })
        } else {
          setError(failure)
        }
      } finally {
        setBusy('')
      }
    }

    async function showConflictDiff() {
      if (docData === null || editorRef.current === null) return
      setBusy('diff')
      try {
        const result = await ACC.api('agents.diff', { path: docData.path, content: editorRef.current.value })
        setDiffModal({ title: t('agents.diffTitle'), text: String(result.diff) })
      } catch (failure) {
        setDiffModal({ title: t('agents.diffTitle'), text: `${t('agents.diffUnavailable')}: ${String(failure.message || failure)}` })
      } finally {
        setBusy('')
      }
    }

    async function showBackupDiff(backup) {
      if (docData === null) return
      setBusy('diff')
      try {
        const result = await ACC.api('agents.diff', { path: docData.path, from: String(backup.name) })
        setDiffModal({ title: `${t('agents.backupDiff')}: ${String(backup.name)}`, text: String(result.diff) })
      } catch (failure) {
        setDiffModal({ title: t('agents.backupDiff'), text: `${t('agents.diffUnavailable')}: ${String(failure.message || failure)}` })
      } finally {
        setBusy('')
      }
    }

    async function confirmRestore() {
      if (docData === null || restoreTarget === null) return
      setBusy('restore')
      setError(null)
      setNotice(null)
      try {
        const result = await ACC.api('agents.restore', { path: docData.path, name: String(restoreTarget.name) })
        setNotice(t('agents.restoredOk', { name: String(restoreTarget.name), backup: String(result.backup.name) }))
        setRestoreTarget(null)
        setDirty(false)
        setEditorEpoch((value) => value + 1)
        reloadAll()
      } catch (failure) {
        if (failure && failure.code === 'conflict') setConflict({ message: failure.message, detail: failure.hint })
        else setError(failure)
        setRestoreTarget(null)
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
      } catch (failure) {
        setError(failure)
      } finally {
        setBusy('')
      }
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

    if (chain.status === 'loading') return h(C.Loading, { label: t('common.loading') })
    if (chain.status === 'error') {
      return h(C.ErrorBox, { error: chain.error, onRetry: chain.reload, label: t('agents.loadFailed') })
    }
    if (chainData === null || readable.length === 0) {
      return h(
        'div',
        { style: S.root },
        h(C.Empty, { title: t('agents.noFile'), hint: t('agents.noFileHint'), action: h(C.Btn, { onClick: chain.reload }, t('common.refresh')) }),
        items.length > 0
          ? h(C.Table, {
            columns: [
              { key: 'displayPath', label: t('agents.file') },
              { key: 'source', label: t('agents.source'), render: (row) => sourceLabel(t, row.source) },
              { key: 'reason', label: t('agents.reason') },
            ],
            rows: items,
            rowKey: 'path',
          })
          : null,
      )
    }

    return h(
      'div',
      { style: S.root },
      h(C.Card, { title: t('agents.title'), subtitle: t('agents.subtitle') }, h(ChainHeader, { chain: chainData, t, onReload: chain.reload })),
      h(
        C.Card,
        { title: t('agents.files') },
        h(
          'div',
          { style: S.split },
          h(
            'div',
            { style: S.list, role: 'listbox', 'aria-label': t('agents.files') },
            items.map((item) => h(FileRow, {
              key: item.path,
              item,
              active: item.path === selectedPath,
              t,
              onSelect: (candidate) => {
                if (candidate.available !== true) return
                setSelectedPath(candidate.path)
                setDirty(false)
                setConflict(null)
                setNotice(null)
                setError(null)
              },
            })),
          ),
          doc.status === 'loading'
            ? h(C.Loading, { label: t('common.loading') })
            : doc.status === 'error'
              ? h(C.ErrorBox, { error: doc.error, onRetry: doc.reload, label: t('agents.readFailed') })
              : docData !== null
                ? h(EditorPane, {
                  doc: docData,
                  t,
                  dirty,
                  busy,
                  conflict,
                  notice,
                  error,
                  onSave: () => doSave(false),
                  onForce: () => doSave(true),
                  onRevert: () => {
                    setDirty(false)
                    setConflict(null)
                    setEditorEpoch((value) => value + 1)
                  },
                  onReload: reloadDocument,
                  onReloadDisk: reloadDocument,
                  onViewDiff: showConflictDiff,
                  onClearConflict: () => setConflict(null),
                  editorRef,
                  editorEpoch,
                  onEditorChange,
                  onTabKey,
                })
                : null,
        ),
      ),
      h(
        C.Card,
        { title: t('agents.validation') },
        report.status === 'loading'
          ? h(C.Loading, { label: t('agents.validating') })
          : report.status === 'error'
            ? h(C.ErrorBox, { error: report.error, onRetry: report.reload, label: t('agents.validateUnavailable') })
            : reportData !== null
              ? h(ValidationPanel, {
                report: { ...reportData, filePath: docData === null ? '' : docData.path },
                t,
                busy: busy === 'ignore',
                onGoto: gotoLine,
                onToggleIgnore: toggleIgnore,
              })
              : null,
      ),
      h(
        C.Card,
        { title: t('agents.backups') },
        backups.status === 'loading'
          ? h(C.Loading, { label: t('common.loading') })
          : backups.status === 'error'
            ? h(C.ErrorBox, { error: backups.error, onRetry: backups.reload, label: t('agents.backupsFailed') })
            : backupsData !== null
              ? h(BackupsPanel, { backups: backupsData, t, busy: busy === 'restore', onRestore: setRestoreTarget, onDiff: showBackupDiff })
              : null,
      ),
      diffModal !== null ? h(DiffModal, { title: diffModal.title, text: diffModal.text, onClose: () => setDiffModal(null), t }) : null,
      restoreTarget !== null
        ? h(RestoreModal, { backup: restoreTarget, t, busy: busy === 'restore', onClose: () => setRestoreTarget(null), onConfirm: confirmRestore })
        : null,
    )
  }

  ACC.registerPage({
    id: 'agents',
    titleKey: 'nav.agents',
    order: 20,
    render: (props) => h(AgentsPage, props),
  })
})()
