/* AGENTS.md editor page — instruction-chain list, editor with its own metadata
 * block, severity-grouped validation with per-line jumps, and backup history.
 *
 * The page owns no transport: every read/write goes through ACC.api, which is
 * the document-relative POST channel of this plugin. Colors use only the host's
 * semantic `--dsw-alias-*` aliases (dark mode is covered by the host redefining
 * the same names). The settings content column already scrolls and is narrow
 * (~360px), so the file list stacks above the editor and only the list itself
 * scrolls; the page never claims height/overflow. */
/* --------------------------------------------------------------------------
 * Shared page-side formatting attached to the kernel object.
 *
 * agents.js is the first page in the build order (scripts/build-client.mjs
 * concatenates pages alphabetically), so these helpers exist before any page
 * renders. Cross-file symbols belong on `ACC` per the client contract
 * (docs/01-CONTRACT.md §4.1); nothing here touches the host or the document
 * tree beyond reading the declared UI language.
 * ------------------------------------------------------------------------ */
ACC.l10n = (function createL10n() {
  /* CJK ideographs plus CJK/full-width punctuation: what the English UI must
   * never render as its own copy. Data the user authored (file bodies, session
   * titles, tool output) is exempt and stays visible. */
  const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

  function lang() {
    try {
      if (typeof ACC.lang === 'function') {
        const value = ACC.lang()
        if (value === 'en' || value === 'zh') return value
      }
    } catch {
      // fall through to the document language
    }
    let declared = 'zh'
    try {
      declared = String(document.documentElement.lang || 'zh')
    } catch {
      declared = 'zh'
    }
    return declared.toLowerCase().indexOf('en') === 0 ? 'en' : 'zh'
  }

  function locale() {
    return lang() === 'en' ? 'en-US' : 'zh-CN'
  }

  function hasCjk(text) {
    return CJK.test(String(text === null || text === undefined ? '' : text))
  }

  function lookup(key) {
    const dictionary = ACC.i18n && ACC.i18n[lang()]
    return dictionary && typeof dictionary[key] === 'string' ? dictionary[key] : undefined
  }

  /** Dictionary value for the current language, or `fallback`. */
  function map(key, fallback) {
    const value = lookup(key)
    if (value !== undefined) return value
    return fallback === undefined || fallback === null ? '' : String(fallback)
  }

  /**
   * Host-provided free text. In Chinese it is shown as-is; in English a mapped
   * translation wins, then ASCII-only host text is shown verbatim, and text
   * that would leak CJK into the English UI is replaced by '' (the caller
   * offers the original through `raw()`).
   */
  function host(key, hostText) {
    const original = hostText === null || hostText === undefined ? '' : String(hostText)
    if (original.length === 0) return ''
    if (lang() !== 'en') return original
    const mapped = lookup(key)
    if (mapped !== undefined) return mapped
    /* ASCII-only host text (evidence, codes, paths) is safe to show verbatim. */
    if (hasCjk(original)) return ''
    return original
  }

  /** Same as `host()` but never returns an empty string. */
  function hostOr(key, hostText, fallback) {
    const value = host(key, hostText)
    return value.length > 0 ? value : String(fallback === undefined ? '' : fallback)
  }

  function toTime(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN
    const parsed = Date.parse(String(value))
    return Number.isFinite(parsed) ? parsed : NaN
  }

  /** Locale-aware relative time ("4 minutes ago" / "4 分钟前"); '' when unknown. */
  function relTime(value, t) {
    const time = toTime(value)
    if (!Number.isFinite(time)) return t ? t('common.unknown') : ''
    const delta = time - Date.now()
    const abs = Math.abs(delta)
    const minute = 60_000
    const hour = 60 * minute
    const day = 24 * hour
    const month = 30 * day
    const year = 365 * day
    let unit = 'second'
    let amount = Math.round(delta / 1000)
    if (abs >= year) {
      unit = 'year'
      amount = Math.round(delta / year)
    } else if (abs >= month) {
      unit = 'month'
      amount = Math.round(delta / month)
    } else if (abs >= day) {
      unit = 'day'
      amount = Math.round(delta / day)
    } else if (abs >= hour) {
      unit = 'hour'
      amount = Math.round(delta / hour)
    } else if (abs >= minute) {
      unit = 'minute'
      amount = Math.round(delta / minute)
    }
    try {
      return new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' }).format(amount, unit)
    } catch {
      return t ? t('common.unknown') : ''
    }
  }

  /** Absolute local date-time; `t('common.unknown')` when the value is invalid. */
  function dateTime(value, t) {
    const text = ACC.fmt.dateTime(value)
    if (text !== '未知') return text
    return t ? t('common.unknown') : ''
  }

  /** Byte size; `t('common.unknown')` when the value is invalid (never a fake 0). */
  function bytes(value, t) {
    const text = ACC.fmt.bytes(value)
    if (text !== '未知') return text
    return t ? t('common.unknown') : ''
  }

  function rawBlock(label, text) {
    const value = text === null || text === undefined ? '' : String(text)
    if (value.length === 0) return null
    if (!(lang() === 'en' && hasCjk(value))) return null
    return h(
      'details',
      { style: { marginTop: '2px' } },
      h('summary', { style: { cursor: 'pointer', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #81858c)' } }, label),
      h(
        'pre',
        {
          style: {
            margin: '4px 0 0',
            padding: '6px 8px',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
            fontSize: '11px',
            lineHeight: '16px',
            border: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.1))',
            borderRadius: '6px',
            color: 'var(--dsw-alias-label-secondary, #61666b)',
          },
          lang: 'zh',
        },
        value,
      ),
    )
  }

  return { lang, locale, hasCjk, map, host, hostOr, relTime, dateTime, bytes, raw: rawBlock }
})();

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
    mono: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)',
    font: 'var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif)',
  }

  const S = {
    root: { display: 'flex', flexDirection: 'column', gap: 12, padding: '8px 0', color: V.label, fontFamily: V.font, fontSize: 13, lineHeight: '22px' },
    split: { display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start' },
    list: { flex: '1 1 260px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2, maxHeight: 260, overflow: 'auto', paddingRight: 2 },
    editorColumn: { flex: '1 1 320px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8 },
    metaRow: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', fontSize: 11, color: V.secondary },
    textarea: {
      width: '100%',
      minHeight: 300,
      padding: 10,
      boxSizing: 'border-box',
      borderRadius: V.radiusSm,
      border: `1px solid ${V.border}`,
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
    issueRow: { display: 'flex', flexDirection: 'column', gap: 2, width: '100%', padding: '6px 8px', borderRadius: V.radiusSm, border: `0.5px solid ${V.border}`, background: 'transparent' },
    monoText: { fontFamily: V.mono, fontSize: 11, color: V.secondary },
    clamp: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' },
  }

  /** @param {(key: string, values?: Record<string, string | number>) => string} t @param {string} source */
  function sourceLabel(t, source) {
    if (source === 'user-global') return t('agents.sourceUserGlobal')
    if (source === 'agents-home') return t('agents.sourceAgentsHome')
    if (source === 'project-local') return t('agents.sourceProjectLocal')
    return t('agents.sourceProject')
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

  /** Collapsible block with a real button header. */
  function Disclosure(props) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
      h(
        'button',
        {
          type: 'button',
          onClick: props.onToggle,
          'aria-expanded': props.open,
          style: { display: 'flex', alignItems: 'center', gap: 6, padding: 0, border: 0, background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', textAlign: 'left' },
        },
        h('span', { 'aria-hidden': 'true' }, props.open ? '▾' : '▸'),
        h('span', { className: 'acc-muted', style: { fontSize: '11px' } }, props.label),
      ),
      props.open ? props.children : null,
    )
  }

  /**
   * One row in the instruction-file list: selected state is explicit, and the
   * budget / byte / line facts ride on the row so the list answers "which file
   * and how big" without opening it.
   * @param {{ item: any, active: boolean, onSelect: Function, t: Function }} props
   */
  function FileRow(props) {
    const item = props.item
    const badges = []
    if (item.available !== true) badges.push(h(C.Badge, { key: 'unavailable', tone: 'warn', title: String(item.reason || '') }, props.t('agents.unavailableFile')))
    if (item.available === true) {
      if (item.deduped === true) badges.push(h(C.Badge, { key: 'deduped', tone: 'neutral', title: props.t('agents.dedupedBy', { path: item.dedupedBy || '' }) }, props.t('agents.deduped')))
      if (item.budgetOmitted === true) badges.push(h(C.Badge, { key: 'omitted', tone: 'warn' }, props.t('agents.omitted')))
      if (item.truncated === true) badges.push(h(C.Badge, { key: 'truncated', tone: 'warn' }, props.t('agents.truncatedBadge')))
      if (item.inEffectiveChain === true) badges.push(h(C.Badge, { key: 'effective', tone: 'success' }, props.t('agents.effective')))
    }
    const disabled = item.available !== true
    return h(
      'button',
      {
        type: 'button',
        className: `acc-list-item${props.active ? ' is-selected' : ''}`,
        onClick: () => props.onSelect(item),
        disabled,
        'aria-selected': props.active,
        title: item.displayPath,
        style: { flexDirection: 'column', alignItems: 'stretch', gap: 2, minHeight: 0, cursor: disabled ? 'not-allowed' : 'pointer', opacity: disabled ? 0.6 : 1 },
      },
      h(
        'span',
        { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
        h('span', { className: 'acc-mono', style: { ...S.clamp, fontSize: 11 } }, item.displayPath),
        h('span', { className: 'acc-grow' }),
        h(C.Badge, { tone: item.source === 'user-global' || item.source === 'agents-home' ? 'info' : 'neutral' }, sourceLabel(props.t, item.source)),
      ),
      h(
        'span',
        { style: { ...S.metaRow, gap: 8 } },
        h('span', null, item.bytes === null || item.bytes === undefined ? props.t('agents.unknown') : ACC.fmt.bytes(item.bytes)),
        item.eol ? h('span', null, props.t(item.eol === 'crlf' ? 'agents.eolCrlf' : item.eol === 'mixed' ? 'agents.eolMixed' : item.eol === 'none' ? 'agents.eolNone' : 'agents.eolLf')) : null,
        item.lineCount !== undefined ? h('span', null, `${props.t('agents.lineCount')} ${ACC.fmt.num(item.lineCount)}`) : null,
        item.mtimeMs ? h('span', null, ACC.l10n.relTime(item.mtimeMs, props.t)) : null,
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
      { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      h(C.KeyValues, {
        items: [
          { label: props.t('agents.cwd'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(chain.cwd || '')) },
          { label: props.t('agents.cwdSource'), value: props.t(sourceKey) },
          { label: props.t('agents.projectRoot'), value: h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(chain.projectRoot || '')) },
          { label: props.t('agents.budget'), value: `${budgetText(props.t, chain.budget.maxBytes)} · ${budgetSourceText(props.t, chain.budget.source)}` },
          {
            label: props.t('agents.bytes'),
            value: `${ACC.fmt.bytes(chain.chains.userGlobal.bytes)} + ${ACC.fmt.bytes(chain.chains.project.bytes)}`,
          },
        ],
      }),
      Array.isArray(chain.warnings) && chain.warnings.length > 0
        ? h(
            C.Notice,
            { tone: 'warn' },
            h('div', null, props.t('agents.warningsFallback')),
            ACC.l10n.raw(props.t('agents.rawHostText'), chain.warnings.join('\n')),
          )
        : null,
    )
  }

  /**
   * @param {{ doc: any, t: Function, dirty: boolean, busy: string, conflict: any,
   *   notice: any, error: any, onSave: Function, onForce: Function, onRevert: Function,
   *   onReload: Function, onReloadDisk: Function, onViewDiff: Function, onClearConflict: Function,
   *   editorRef: any, editorEpoch: number, onEditorChange: Function, onTabKey: Function }} props
   */
  function EditorPane(props) {
    const doc = props.doc
    const [openMeta, setOpenMeta] = ACC.useState(false)
    const eolKey = doc.eol === 'crlf' ? 'agents.eolCrlf' : doc.eol === 'mixed' ? 'agents.eolMixed' : doc.eol === 'none' ? 'agents.eolNone' : 'agents.eolLf'
    const busy = props.busy
    return h(
      'div',
      { style: S.editorColumn },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' } },
        h('h4', { className: 'acc-section-title' }, props.t('agents.editor')),
        h(
          'div',
          { className: 'acc-row', style: { gap: 6 } },
          h(C.Btn, { tone: 'primary', onClick: props.onSave, disabled: busy === 'save' || !props.dirty, icon: 'check' }, busy === 'save' ? props.t('agents.saving') : props.t('agents.save')),
          h(C.Btn, { onClick: props.onRevert, disabled: !props.dirty || busy === 'save' }, props.t('agents.revert')),
          h(C.Btn, { onClick: props.onReload, disabled: busy === 'save' }, props.t('agents.reload')),
        ),
      ),
      h(
        'div',
        { style: S.metaRow },
        h('span', { className: 'acc-mono', style: { ...S.clamp, maxWidth: '190px' }, title: doc.displayPath }, doc.displayPath),
        h(C.Badge, { tone: doc.bom ? 'warn' : 'neutral' }, doc.bom ? props.t('agents.encodingBom') : props.t('agents.encodingUtf8')),
        h(C.Badge, { tone: doc.eol === 'mixed' ? 'warn' : 'neutral' }, props.t(eolKey)),
        h(C.Badge, { tone: doc.guard === 'hash-only' ? 'warn' : 'success', title: doc.guard === 'hash-only' ? props.t('agents.guardHashOnly') : props.t('agents.guardHostVersion') }, props.t('agents.guard')),
        props.dirty ? h(C.Badge, { tone: 'warn' }, props.t('agents.dirty')) : h(C.Badge, { tone: 'neutral' }, props.t('agents.clean')),
      ),
      h(
        Disclosure,
        { open: openMeta, onToggle: () => setOpenMeta((value) => !value), label: props.t('agents.metaToggle') },
        h(C.KeyValues, {
          items: [
            { label: props.t('agents.bytes'), value: ACC.fmt.bytes(doc.bytes) },
            { label: props.t('agents.lineCount'), value: ACC.fmt.num(doc.lineCount) },
            { label: props.t('agents.charCount'), value: ACC.fmt.num(doc.charCount) },
            { label: props.t('agents.trailingNewline'), value: doc.endsWithNewline ? props.t('agents.hasTrailing') : props.t('agents.noTrailing') },
            { label: props.t('agents.hash'), value: h('span', { className: 'acc-mono' }, String(doc.hash || '').slice(0, 16)) },
            {
              label: props.t('agents.budget'),
              value: `${ACC.fmt.bytes(doc.bytes)} / ${doc.budget && doc.budget.maxBytes !== null && doc.budget.maxBytes !== undefined ? ACC.fmt.bytes(doc.budget.maxBytes) : props.t('agents.budgetUnknown')}`,
            },
          ],
        }),
      ),
      props.conflict !== null
        ? h(
            C.Notice,
            { tone: 'danger' },
            h('div', { style: { fontWeight: 600 } }, props.t('agents.conflictTitle')),
            h('div', null, props.t('agents.conflictHint')),
            props.conflict.detail
              ? h('div', { style: S.monoText }, ACC.l10n.host('agents.conflictDetailGeneric', props.conflict.detail) || props.t('agents.conflictDetailGeneric'))
              : null,
            ACC.l10n.raw(props.t('agents.rawHostText'), props.conflict.detail),
            h(C.Notice, { tone: 'info' }, props.t('agents.conflictReloadHint')),
            h(
              'div',
              { className: 'acc-row', style: { gap: 6, marginTop: 2 } },
              h(C.Btn, { tone: 'primary', onClick: props.onReloadDisk }, props.t('agents.conflictReloadPrimary')),
              h(C.Btn, { onClick: props.onViewDiff }, props.t('agents.viewDiff')),
              h(C.Btn, { tone: 'danger', onClick: props.onForce }, props.t('agents.conflictForcePrimary')),
              h(C.Btn, { tone: 'ghost', onClick: props.onClearConflict }, props.t('common.cancel')),
            ),
          )
        : null,
      props.error !== null ? h(C.Notice, { tone: 'danger' }, `${props.t('agents.saveFailed')}: ${props.error.code || 'error'} · ${props.error.message || props.error}`) : null,
      busy === 'save' ? h(C.Notice, { tone: 'info' }, props.t('agents.savingHint')) : null,
      props.notice !== null ? h(C.Notice, { tone: 'success' }, props.notice) : null,
      h('textarea', {
        key: `${doc.path}:${doc.hash}:${props.editorEpoch}`,
        ref: props.editorRef,
        defaultValue: doc.text,
        onChange: props.onEditorChange,
        onKeyDown: props.onTabKey,
        spellCheck: false,
        wrap: 'off',
        'aria-label': props.t('agents.editor'),
        'aria-describedby': 'acc-agents-tab-hint',
        style: S.textarea,
      }),
      h('div', { id: 'acc-agents-tab-hint', style: S.monoText }, props.t('agents.tabHint')),
    )
  }

  /**
   * Validation report grouped by severity (error → warn → info). Every row
   * carries its line number and a jump button, so a finding is locatable.
   * @param {{ report: any, t: Function, onGoto: Function, onToggleIgnore: Function, busy: boolean }} props
   */
  function ValidationPanel(props) {
    const report = props.report
    const items = Array.isArray(report.items) ? report.items : []
    const [openGroups, setOpenGroups] = ACC.useState({ error: true, warn: true, info: false })
    const groups = ['error', 'warn', 'info'].map((severity) => ({
      severity,
      items: items.filter((item) => item.severity === severity),
    }))
    const noteFor = (issue) => (issue.category === 'analysis' ? props.t('agents.manualCheck') : props.t('agents.deterministic'))
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
      h(
        'div',
        { className: 'acc-row', style: { gap: 6 } },
        h(C.Badge, { tone: report.counts.error > 0 ? 'danger' : 'neutral' }, `${props.t('agents.severityError')} ${report.counts.error}`),
        h(C.Badge, { tone: report.counts.warn > 0 ? 'warn' : 'neutral' }, `${props.t('agents.severityWarn')} ${report.counts.warn}`),
        h(C.Badge, { tone: 'info' }, `${props.t('agents.severityInfo')} ${report.counts.info}`),
        report.counts.ignored > 0 ? h(C.Badge, { tone: 'neutral' }, `${props.t('agents.ignoredBadge')} ${report.counts.ignored}`) : null,
      ),
      h(
        'div',
        { style: S.metaRow },
        h('span', null, props.t('agents.checkedFiles', { count: items.length > 0 ? new Set(items.map((item) => item.file)).size : 0 })),
        h('span', null, `${props.t('agents.budget')}: ${report.budget.maxBytes === null ? props.t('agents.unknown') : ACC.fmt.bytes(report.budget.maxBytes)}`),
        report.budget.overBudget ? h(C.Badge, { tone: 'danger' }, props.t('agents.omitted')) : null,
      ),
      report.note ? h(C.Notice, { tone: 'info' }, report.note) : null,
      items.length === 0 ? h(C.Notice, { tone: 'success' }, props.t('agents.noIssues')) : null,
      groups.map((group) =>
        group.items.length === 0
          ? null
          : h(
              'div',
              { key: group.severity, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h(
                'button',
                {
                  type: 'button',
                  onClick: () => setOpenGroups((previous) => ({ ...previous, [group.severity]: !previous[group.severity] })),
                  'aria-expanded': openGroups[group.severity] !== false,
                  style: { display: 'flex', alignItems: 'center', gap: 6, padding: 0, border: 0, background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer', textAlign: 'left' },
                },
                h('span', { 'aria-hidden': 'true' }, openGroups[group.severity] !== false ? '▾' : '▸'),
                h(C.Badge, { tone: severityTone(group.severity) }, `${severityLabel(group.severity, props.t)} ${group.items.length}`),
              ),
              openGroups[group.severity] === false
                ? null
                : group.items.map((issue) => {
                    const ruleKey = typeof issue.rule === 'string' && issue.rule.length > 0 ? issue.rule : 'generic'
                    const reasonText = ACC.l10n.host(`agents.rule.${ruleKey}.reason`, issue.reason)
                    const fixText = ACC.l10n.host(`agents.rule.${ruleKey}.fix`, issue.fix)
                    return h(
                      'div',
                      { key: issue.fingerprint, style: { ...S.issueRow, opacity: issue.ignored ? 0.55 : 1 } },
                      h(
                        'div',
                        { className: 'acc-row', style: { gap: 6 } },
                        h(C.Badge, { tone: severityTone(group.severity) }, severityLabel(group.severity, props.t)),
                        h('button', {
                          type: 'button',
                          className: 'acc-btn acc-btn-ghost',
                          onClick: () => props.onGoto(issue.line),
                          title: props.t('agents.gotoLine', { line: issue.line }),
                          'aria-label': props.t('agents.gotoLine', { line: issue.line }),
                          style: { padding: '0 6px', fontFamily: V.mono, fontSize: 11 },
                        }, `↦ ${props.t('agents.line')} ${issue.line}${issue.lineEnd && issue.lineEnd !== issue.line ? `–${issue.lineEnd}` : ''}`),
                        h('span', { className: 'acc-mono', style: { fontSize: 11, ...S.clamp, maxWidth: '110px' }, title: String(issue.rule || issue.type || '') }, String(issue.rule || issue.type || '')),
                        h('span', { className: 'acc-grow' }),
                        h(C.Btn, { tone: 'ghost', disabled: props.busy, onClick: () => props.onToggleIgnore(issue), style: { padding: '0 6px' }, ariaLabel: `${issue.ignored ? props.t('agents.unignore') : props.t('agents.ignore')} — ${props.t(`diagnostics.check.${issue.rule}`)}` }, issue.ignored ? props.t('agents.unignore') : props.t('agents.ignore')),
                      ),
                      h('div', { style: { fontSize: 12, wordBreak: 'break-word' } }, reasonText),
                      h(
                        'div',
                        { style: S.monoText },
                        `${props.t('agents.issueKind')}: ${noteFor(issue)}${fixText ? ` · ${props.t('agents.fix')}: ${fixText}` : ''}${issue.ignored ? ` · ${props.t('agents.ignoredBadge')}` : ''}`,
                      ),
                      ACC.l10n.raw(props.t('agents.rawHostText'), `${String(issue.reason || '')}\n${String(issue.fix || '')}`),
                    )
                  }),
            ),
      ),
    )
  }

  /**
   * Backup history as a compact table: time, size, note and the two actions.
   * @param {{ backups: any, t: Function, onRestore: Function, onDiff: Function, busy: boolean }} props
   */
  function BackupsPanel(props) {
    const backups = props.backups
    const items = Array.isArray(backups.items) ? backups.items : []
    return h(
      C.Table,
      {
        columns: [
          {
            key: 'createdAt',
            label: props.t('agents.backupTime'),
            render: (row) =>
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '1px' } },
                h('span', { style: { fontSize: 11 } }, ACC.l10n.dateTime(row.createdAt, props.t)),
                h('span', { className: 'acc-muted', style: { fontSize: 11 } }, ACC.l10n.relTime(row.createdAt, props.t)),
                h('span', { className: 'acc-muted', style: { fontSize: 11, ...S.clamp, maxWidth: '150px' }, title: String(row.note || '') }, row.note ? String(row.note) : '—'),
              ),
          },
          { key: 'bytes', label: props.t('agents.backupBytes'), align: 'right', render: (row) => ACC.fmt.bytes(row.bytes) },
          {
            key: 'actions',
            label: '',
            align: 'right',
            render: (row) =>
              h(
                'div',
                { className: 'acc-row', style: { gap: 4, justifyContent: 'flex-end' } },
                h(C.Btn, { tone: 'ghost', onClick: () => props.onDiff(row), style: { padding: '0 6px' } }, props.t('agents.backupDiff')),
                h(C.Btn, { tone: 'danger', disabled: props.busy, onClick: () => props.onRestore(row), style: { padding: '0 6px' } }, props.t('agents.restore')),
              ),
          },
        ],
        rows: items,
        rowKey: 'name',
        empty: h(C.Empty, {
          title: props.t('agents.noBackups'),
          hint: props.t('agents.noBackupsHint'),
          icon: 'inbox',
          action: h(C.Btn, { onClick: props.onRefresh, icon: 'retry' }, props.t('agents.noBackupsAction')),
        }),
      },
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
        return line
      })
      .join('\n')
  }

  /** Line-level diff block shared by the diff dialog and the save confirmation. */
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

  /** @param {{ title: string, text: string, onClose: Function, t: Function }} props */
  function DiffModal(props) {
    return h(C.Modal, { title: props.title, onClose: props.onClose }, h(DiffView, { text: props.text, t: props.t }))
  }

  /**
   * Save confirmation: shows the exact diff that will be written and states that
   * the current file is backed up first. The primary action names both effects.
   * @param {{ metadata: any, diff: any, t: Function, busy: boolean, onClose: Function, onConfirm: Function }} props
   */
  function SaveConfirm(props) {
    const { t, metadata, diff } = props
    return h(
      C.Modal,
      {
        title: t('agents.saveConfirmTitle'),
        tone: 'warning',
        onClose: props.onClose,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { tone: 'ghost', onClick: props.onClose, disabled: props.busy }, t('common.cancel')),
          h(C.Btn, { tone: 'primary', onClick: props.onConfirm, disabled: props.busy, icon: 'check' }, props.busy ? t('agents.saving') : t('agents.saveConfirmCta')),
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
          ? h(C.ErrorBox, { error: diff.error, label: t('agents.diffUnavailable') })
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
              h('div', { className: 'acc-section-title' }, diff.added === undefined && diff.removed === undefined ? t('agents.diffTitle') : t('agents.addedRemoved', { added: String(diff.added === undefined ? '—' : diff.added), removed: String(diff.removed === undefined ? '—' : diff.removed) })),
              h(DiffView, { text: diff.text, t }),
            ),
    )
  }

  /** @param {{ backup: any, onClose: Function, onConfirm: Function, busy: boolean, t: Function }} props */
  function RestoreModal(props) {
    return h(
      C.Modal,
      {
        title: props.t('agents.restoreConfirmTitle'),
        tone: 'warning',
        onClose: props.onClose,
        footer: h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'flex-end' } },
          h(C.Btn, { onClick: props.onClose }, props.t('common.cancel')),
          h(C.Btn, { tone: 'danger', disabled: props.busy, onClick: props.onConfirm }, props.busy ? props.t('agents.restoring') : props.t('agents.restoreCta')),
        ),
      },
      h('div', null, props.t('agents.restoreConfirmBody', { name: String(props.backup.name) })),
      h(C.Notice, { tone: 'warn' }, props.t('agents.restoreConfirmDanger')),
      h(C.Notice, { tone: 'info' }, props.t('agents.restoreScope')),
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
    const [conflict, setConflict] = ACC.useState(null)
    const [diffModal, setDiffModal] = ACC.useState(null)
    const [saveConfirm, setSaveConfirm] = ACC.useState(null)
    const [restoreTarget, setRestoreTarget] = ACC.useState(null)
    const [editorEpoch, setEditorEpoch] = ACC.useState(0)
    const [validationKey, setValidationKey] = ACC.useState(0)
    const editorRef = ACC.useRef(null)

    const chain = ACC.useAsync((context) => ACC.api('agents.files', { limit: 200 }, context), [reloadKey])
    const chainData = chain.status === 'ready' ? chain.data : null
    const items = chainData && Array.isArray(chainData.items) ? chainData.items : []
    const readable = items.filter((item) => item.available === true)

    ACC.useEffect(() => {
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

    const reloadAll = ACC.useCallback(() => {
      setReloadKey((value) => value + 1)
      setValidationKey((value) => value + 1)
    }, [])

    const reloadDocument = ACC.useCallback(() => {
      setConflict(null)
      setError(null)
      setNotice(null)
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

    /** Open the save confirmation and compute the on-disk diff first. */
    async function requestSave() {
      if (docData === null || editorRef.current === null) return
      const content = editorRef.current.value
      setSaveConfirm({ metadata: docData, status: 'loading', text: '', added: undefined, removed: undefined })
      try {
        const result = await ACC.api('agents.diff', { path: docData.path, content })
        setSaveConfirm({
          metadata: docData,
          status: 'ready',
          text: String(result.diff || ''),
          added: result.added,
          removed: result.removed,
          nextBytes: result.nextBytes,
        })
      } catch (failure) {
        setSaveConfirm({ metadata: docData, status: 'error', error: failure, text: '' })
      }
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
        setSaveConfirm(null)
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
      { style: S.root },
      h(
        C.Card,
        {
          title: t('agents.title'),
          subtitle: t('agents.subtitle'),
          actions: h(C.Btn, { tone: 'ghost', onClick: chain.reload, icon: 'retry', ariaLabel: t('agents.refreshChain') }, t('agents.refreshChain')),
        },
        h(ChainHeader, { chain: chainData, t, onReload: chain.reload }),
      ),
      h(
        C.Card,
        {
          title: t('agents.files'),
          subtitle: t('agents.fileListHint'),
          actions: h(C.Badge, { tone: 'neutral' }, t('agents.fileCount', { count: items.length })),
        },
        h(
          'div',
          { style: S.split },
          h(
            'div',
            { style: S.list, role: 'listbox', 'aria-label': t('agents.files') },
            items.map((item) =>
              h(FileRow, {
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
              }),
            ),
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
                    onSave: requestSave,
                    onForce: () => doSave(true),
                    onRevert: () => {
                      setDirty(false)
                      setConflict(null)
                      setNotice(null)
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
        { title: t('agents.validation'), subtitle: t('agents.validationHint') },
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
        { title: t('agents.backups'), subtitle: t('agents.backupsHint') },
        backups.status === 'loading'
          ? h(C.Loading, { label: t('common.loading') })
          : backups.status === 'error'
            ? h(C.ErrorBox, { error: backups.error, onRetry: backups.reload, label: t('agents.backupsFailed') })
            : backupsData !== null
              ? h(BackupsPanel, { backups: backupsData, t, busy: busy === 'restore', onRestore: setRestoreTarget, onDiff: showBackupDiff, onRefresh: backups.reload })
              : null,
      ),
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
            onClose: () => setSaveConfirm(null),
            onConfirm: () => doSave(false),
          })
        : null,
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
    group: 'edit',
    render: (props) => h(AgentsPage, props),
  })
})()
