/* AGENTS.md editor page — one toolbar (file picker, save, templates, backups,
 * unsaved state) over the editor, with a compact validation line under it.
 * Scope/budget facts live in a collapsed disclosure; backups and built-in
 * templates open in host modals.
 *
 * The page owns no transport: every read/write goes through ACC.api, which is
 * the document-relative POST channel of this plugin. Colors use only the host's
 * semantic `--dsw-alias-*` aliases (dark mode is covered by the host redefining
 * the same names). The settings content column already scrolls and is narrow
 * (~360px), so the page never claims height/overflow. */

(function agentsPage() {
  /** Root rhythm: vertical only (the host owns padding and scrolling). */
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }

  /** Host theme tokens actually present in the shell (COMPAT-CLIENT §4.2). */
  const V = {
    label: 'var(--dsw-alias-label-primary, #0f1115)',
    secondary: 'var(--dsw-alias-label-secondary, #61666b)',
    tertiary: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary, #81858c))',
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
    mono: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    font: 'var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif)',
  }

  const S = {
    editorColumn: { display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 },
    metaRow: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 11, color: V.secondary },
    issueRow: { display: 'flex', flexDirection: 'column', gap: 2, width: '100%', padding: '6px 8px', borderRadius: V.radiusSm, border: `0.5px solid ${V.border}`, background: 'transparent', boxSizing: 'border-box' },
    monoText: { fontFamily: V.mono, fontSize: 11, color: V.secondary },
  }

  /** @param {(key: string, values?: Record<string, string | number>) => string} t @param {string} source */
  function sourceLabel(t, source) {
    if (source === 'user-global') return t('agents.sourceUserGlobal')
    if (source === 'agents-home') return t('agents.sourceAgentsHome')
    if (source === 'project-local') return t('agents.sourceProjectLocal')
    return t('agents.sourceProject')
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

  /** Strict locale pick from `{zh, en}` copy; empty when the current UI has none. */
  function localized(value, language) {
    if (typeof value === 'string' && value.length > 0) return value
    if (value === null || typeof value !== 'object') return ''
    const preferred = language === 'en' ? value.en : value.zh
    return typeof preferred === 'string' ? preferred : ''
  }

  /**
   * Collapsible scope and budget facts, closed by default.
   * @param {{ chain: any, t: Function }} props
   */
  function ScopeDisclosure(props) {
    const { chain, t } = props
    const [open, setOpen] = ACC.useState(false)
    const budget = chain.budget || {}
    const chains = chain.chains || {}
    const userGlobal = chains.userGlobal || {}
    const project = chains.project || {}
    const warnings = Array.isArray(chain.warnings) ? chain.warnings : []
    return h(
      C.Disclosure,
      { open, label: t('agents.scopeTitle'), hint: t('agents.scopeHint'), onToggle: () => setOpen(!open) },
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
      warnings.length > 0 ? h(C.Notice, { tone: 'warn' }, t('agents.warningsFallback')) : null,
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
          style: { flex: '1 1 180px', minWidth: 0, maxWidth: 300, height: 28, minHeight: 28, padding: '2px 8px', fontSize: 12 },
        },
        props.items.map((item) =>
          h(
            'option',
            {
              key: item.path,
              value: item.path,
              disabled: item.available !== true || item.deduped === true || item.editable === false,
            },
            String(item.displayPath || item.path || ''),
          ),
        ),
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
            h(C.Notice, { tone: 'info' }, t('agents.conflictReloadHint')),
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
      { style: { ...S.issueRow, opacity: ignored ? 0.6 : 1 } },
      h(
        'div',
        { className: 'acc-row', style: { gap: 6 } },
        h(C.Badge, { tone: severityTone(severity) }, severityLabel(severity, t)),
        h(
          'button',
          {
            type: 'button',
            className: 'acc-btn acc-btn-ghost',
            onClick: () => props.onGoto(line),
            title: t('agents.gotoLine', { line }),
            'aria-label': t('agents.gotoLine', { line }),
            style: { height: 24, padding: '0 6px', fontFamily: V.mono, fontSize: 11 },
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
   * @param {{ report: any, t: Function, busy: boolean, onGoto: Function, onToggleIgnore: Function }} props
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
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      h(
        'div',
        { className: 'acc-row', style: { gap: 8 } },
        failedCount === 0
          ? h(C.Badge, { tone: 'success' }, t('agents.checkPassed'))
          : h(C.Badge, { tone: errors.length > 0 ? 'danger' : 'warn' }, t('agents.checkFailedCount', { count: failedCount })),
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
    const lines = localizeDiff(props.text, props.t).split('\n')
    if (lines.length === 0 || (lines.length === 1 && lines[0].length === 0)) {
      return h(C.Notice, { tone: 'info' }, props.t('agents.diffEmpty'))
    }
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', border: `0.5px solid ${V.border}`, borderRadius: V.radiusSm, overflow: 'hidden' } },
      lines.slice(0, 600).map((line, index) => {
        const kind = line.startsWith('@@') ? 'hunk' : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'context'
        const background = kind === 'add' ? 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #22c55e) 14%, transparent)'
          : kind === 'del' ? 'color-mix(in srgb, var(--dsw-alias-state-error-primary, #ec1313) 14%, transparent)'
            : kind === 'hunk' ? V.hover : 'transparent'
        const color = kind === 'add' ? V.success : kind === 'del' ? V.error : 'inherit'
        return h(
          'div',
          { key: String(index), style: { padding: '0 8px', background, color: kind === 'context' ? 'inherit' : color, fontFamily: V.mono, fontSize: 11, lineHeight: '17px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
          line.length === 0 ? ' ' : line,
        )
      }),
    )
  }

  /** @param {{ title: string, text?: string, error?: boolean, onClose: Function, t: Function }} props */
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
        : h(DiffView, { text: props.text ?? '', t: props.t }),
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
              h(DiffView, { text: diff.text, t }),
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
              h(DiffView, { text: props.diff.text, t }),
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

  /**
   * Built-in templates modal: lists only built-in templates, reads the picked
   * template's declared variables through `templates.get`, renders it through
   * `templates.preview` with the current variable values, and inserts the
   * rendered text into the editor buffer without writing disk. Required
   * variables without a value are listed by the host as `missing`; insert stays
   * disabled until none remain.
   * @param {{ t: Function, docPath: string, onClose: Function, onInsert: Function }} props
   */
  function TemplatesModal(props) {
    const { t, docPath } = props
    const [reloadTick, setReloadTick] = ACC.useState(0)
    const [listState, setListState] = ACC.useState({ status: 'loading' })
    const [selectedId, setSelectedId] = ACC.useState('')
    const [detailState, setDetailState] = ACC.useState({ status: 'idle', variables: [] })
    const [values, setValues] = ACC.useState({})
    const [preview, setPreview] = ACC.useState({ status: 'idle', id: '' })
    const language = ACC.l10n.lang()
    const valuesKey = JSON.stringify(values)
    const loadedTemplateRef = ACC.useRef('')

    ACC.useEffect(() => {
      let alive = true
      setListState({ status: 'loading' })
      ACC.api('templates.list', {}).then(
        (result) => {
          if (!alive) return
          const all = result && Array.isArray(result.items) ? result.items : []
          const builtin = all.filter((item) => item && (item.builtin === true || item.source === 'builtin'))
          setListState({ status: 'ready', items: builtin })
          setSelectedId((previous) => (builtin.some((item) => item.id === previous) ? previous : (builtin.length > 0 ? builtin[0].id : '')))
        },
        (error) => {
          if (alive) setListState({ status: 'error', error })
        },
      )
      return () => {
        alive = false
      }
    }, [reloadTick])

    ACC.useEffect(() => {
      if (selectedId === '' || typeof docPath !== 'string' || docPath.length === 0) {
        setDetailState({ status: 'idle', variables: [] })
        return undefined
      }
      let alive = true
      setDetailState({ status: 'loading', variables: [] })
      ACC.api('templates.get', { id: selectedId, path: docPath, variables: {} }).then(
        (result) => {
          if (!alive) return
          const declared = result && Array.isArray(result.variables) ? result.variables : []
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
      return () => {
        alive = false
      }
    }, [selectedId, docPath, reloadTick])

    ACC.useEffect(() => {
      if (selectedId === '' || typeof docPath !== 'string' || docPath.length === 0) {
        setPreview({ status: 'idle', id: '' })
        return undefined
      }
      let alive = true
      setPreview({ status: 'loading', id: selectedId })
      const provided = {}
      let parsed = {}
      try {
        parsed = JSON.parse(valuesKey)
      } catch {
        parsed = {}
      }
      for (const [name, value] of Object.entries(parsed)) {
        if (typeof value === 'string' && value.length > 0) provided[name] = value
      }
      ACC.api('templates.preview', { id: selectedId, path: docPath, variables: provided }).then(
        (result) => {
          if (!alive) return
          const variables = result && result.variables ? result.variables : {}
          setPreview({
            status: 'ready',
            id: selectedId,
            text: String(result && result.text !== undefined ? result.text : ''),
            missing: Array.isArray(variables.missing) ? variables.missing : [],
          })
        },
        (error) => {
          if (alive) setPreview({ status: 'error', id: selectedId, error })
        },
      )
      return () => {
        alive = false
      }
    }, [selectedId, docPath, reloadTick, valuesKey])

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
    let body
    if (listState.status === 'loading') {
      body = h(C.Loading, { label: t('agents.templatesLoading') })
    } else if (listState.status === 'error') {
      body = h(C.ErrorBox, { error: listState.error, onRetry: () => setReloadTick((value) => value + 1), label: t('agents.templatesFailed') })
    } else if (listState.items.length === 0) {
      body = h(C.Empty, { title: t('agents.templatesEmpty'), icon: 'templates' })
    } else {
      const selected = listState.items.find((item) => item.id === selectedId) || null
      const description = selected ? localized(selected.description, language) : ''
      const declared = detailState.variables
      body = [
        h(
          'div',
          { key: 'pick', className: 'acc-field' },
          h('label', { className: 'acc-label', htmlFor: 'acc-agents-template-select' }, t('agents.templateSelect')),
          h(
            'select',
            {
              id: 'acc-agents-template-select',
              className: 'acc-select',
              value: selectedId,
              onChange: (event) => setSelectedId(event.target.value),
            },
            listState.items.map((item) => {
              const title = localized(item.title, language) || String(item.id || '')
              return h('option', { key: item.id, value: item.id }, title)
            }),
          ),
        ),
        description ? h('div', { key: 'desc', style: { fontSize: 12, color: V.secondary } }, description) : null,
        language === 'en'
          ? h(C.Notice, { key: 'lang', tone: 'info' }, t('agents.templateBodyLanguageNote'))
          : null,
        declared.length > 0
          ? h(
              'div',
              { key: 'vars', style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              declared.map((variable) => {
                const name = String(variable.name)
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
                    value: values[name] ?? '',
                    placeholder: String(variable.example || variable.default || ''),
                    'aria-label': label,
                    spellCheck: 'false',
                    onChange: (event) => setValues((previous) => ({ ...previous, [name]: event.target.value })),
                  }),
                )
              }),
            )
          : detailState.status === 'error'
            ? h(C.Notice, { key: 'vars', tone: 'danger' }, t('agents.templatesFailed'))
            : null,
        h(
          'div',
          { key: 'preview', style: { display: 'flex', flexDirection: 'column', gap: 6 } },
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
        ),
      ]
    }

    const insertReady = activePreview.status === 'ready' && blockingMissing.length === 0
    return h(
      C.Modal,
      {
        title: t('agents.templatesTitle'),
        onClose: props.onClose,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { onClick: props.onClose }, t('common.cancel')),
          h(
            C.Btn,
            {
              tone: 'primary',
              disabled: !insertReady,
              title: insertReady ? undefined : t('agents.templateMissingRule'),
              onClick: () => {
                if (insertReady) props.onInsert(activePreview.text)
              },
            },
            t('agents.templateInsert'),
          ),
        ),
      },
      body,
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
        setEditDiff({ title: t('agents.diffTitle'), text: String(result.diff || ''), error: false })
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
                { key: 'reason', label: t('agents.reason'), render: (row) => h('span', { className: 'acc-muted', style: { fontSize: 11 } }, String(row.reason || '—')) },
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
                        busy: busy === 'ignore',
                        onGoto: gotoLine,
                        onToggleIgnore: toggleIgnore,
                      })
                    : null,
            ),
      h(ScopeDisclosure, { chain: chainData, t }),
      saveConfirm !== null
        ? h(SaveConfirm, {
            metadata: saveConfirm.metadata,
            diff: saveConfirm.status === 'loading'
              ? { status: 'loading' }
              : saveConfirm.status === 'error'
                ? { status: 'error', error: saveConfirm.error }
                : { status: 'ready', text: saveConfirm.text, added: saveConfirm.added, removed: saveConfirm.removed, nextBytes: saveConfirm.nextBytes },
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
            onClose: () => setEditDiff(null),
            t,
          })
        : null,
      templatesOpen && docData !== null
        ? h(TemplatesModal, {
            t,
            docPath: docData.path,
            onClose: () => setTemplatesOpen(false),
            onInsert: insertTemplate,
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
