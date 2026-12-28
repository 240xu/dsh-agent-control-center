/* "Settings & About" page — single integrated home for plugin identity,
 * runtime/module status and all editable plugin settings.
 *
 * Top: compact About card (name, version, module readiness, DSH/Profile,
 * one-line today usage link, quick links to AGENTS.md / Diagnostics / Usage).
 * Body: left category list + right settings/tools pane. Settings categories use
 * prefs.get / prefs.set overrides stored in plugin state.json (hot-effective);
 * tool categories reuse the existing More/Usage/Models components without
 * duplicating implementations.
 */
(function aboutPage() {
  const h = React.createElement
  const { useState, useEffect, useCallback, useRef } = React
  const C = ACC.components
  const STACK = { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }

  const CATEGORIES = [
    { id: 'general', labelKey: 'about.cat.general' },
    { id: 'model', labelKey: 'about.cat.model' },
    { id: 'usage', labelKey: 'about.cat.usage' },
    { id: 'pricing', labelKey: 'about.cat.pricing' },
    { id: 'quota', labelKey: 'about.cat.quota' },
    { id: 'system', labelKey: 'about.cat.system' },
    { id: 'tools', labelKey: 'about.cat.tools' },
  ]

  const TOOL_TABS = [
    { id: 'tools', labelKey: 'about.tool.tools' },
    { id: 'runtime', labelKey: 'about.tool.runtime' },
    { id: 'sessions', labelKey: 'about.tool.sessions' },
    { id: 'workspace', labelKey: 'about.tool.workspace' },
    { id: 'remote', labelKey: 'about.tool.remote' },
  ]

  function num(value) {
    return ACC.fmt.num(Number(value || 0))
  }

  /* ------------------------------------------------------------------------ */
  /* Top About card                                                           */
  /* ------------------------------------------------------------------------ */

  function AboutHero(props) {
    const { summary, t, navigate, onRefresh, refreshing } = props
    const env = summary && typeof summary.environment === 'object' && summary.environment !== null ? summary.environment : {}
    const modules = Array.isArray(summary?.modules) ? summary.modules : []
    const fullCount = modules.filter((m) => m !== null && typeof m === 'object' && m.state === 'FULL').length
    const badCount = Math.max(0, modules.length - fullCount)
    const allFull = modules.length > 0 && badCount === 0
    const version = String(summary?.pluginVersion || env.pluginVersion || '')
    const usageToday = summary && typeof summary.usageToday === 'object' && summary.usageToday !== null ? summary.usageToday : {}
    const usageTokens = usageToday?.totals?.totalTokens ?? usageToday?.totalTokens ?? 0
    let usageLine = ''
    if (usageToday && usageToday.available !== false) {
      const cost = typeof usageToday.cost === 'number' && typeof usageToday.currency === 'string' && usageToday.currency.length > 0
        ? ACC.fmt.money(usageToday.cost, usageToday.currency)
        : null
      usageLine = cost !== null ? t('about.todayLine', { tokens: num(usageTokens), cost }) : t('about.todayNoCost', { tokens: num(usageTokens) })
    }

    return h(
      'section',
      { className: 'acc-about-hero', 'aria-label': t('nav.about') },
      h(
        'div',
        { className: 'acc-about-hero-main' },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: 0 } },
          h('span', { className: 'acc-about-logo', 'aria-hidden': 'true' }, h(C.Icon, { name: 'console', size: 20 })),
          h('span', { style: { fontSize: 15, fontWeight: 500, color: 'var(--acc-fg)' } }, t('nav.title')),
          version ? h(C.Badge, { tone: 'info' }, `v${version}`) : null,
          modules.length > 0
            ? h(
                C.Badge,
                { tone: allFull ? 'success' : 'warn' },
                badCount > 0 ? t('about.modulesPartial', { full: fullCount, total: modules.length, bad: badCount }) : t('about.modulesBadge', { full: fullCount, total: modules.length }),
              )
            : null,
          env.readOnly === true
            ? h(C.Badge, { tone: 'warn' }, t('about.readOnly'))
            : h(C.Badge, { tone: 'neutral' }, t('about.readWrite')),
        ),
        h(
          'div',
          { style: { fontSize: 12, lineHeight: '18px', color: 'var(--acc-fg-weak)', marginTop: '6px' } },
          [
            env.dshVersion ? `DSH ${env.dshVersion}` : null,
            env.profile ? `Profile ${env.profile}` : null,
            env.node ? `Node ${env.node}` : null,
            env.platform || null,
          ].filter(Boolean).join(' · '),
        ),
        usageLine.length > 0
          ? h('div', { style: { fontSize: 12, lineHeight: '18px', color: 'var(--acc-fg)', marginTop: '4px' } }, usageLine)
          : null,
      ),
      h(
        'div',
        { className: 'acc-row', style: { gap: '6px', flexWrap: 'wrap', flexShrink: 0 } },
        h(C.Btn, { tone: 'ghost', icon: 'retry', disabled: refreshing === true, onClick: onRefresh, ariaLabel: t('about.refresh'), title: t('about.refresh') }, t('common.refresh')),
        h(C.Btn, { tone: 'ghost', onClick: () => navigate('agents') }, t('about.openAgents')),
        h(C.Btn, { tone: 'ghost', onClick: () => navigate('diagnostics') }, t('about.openDiag')),

      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* General (environment + modules, shown once)                              */
  /* ------------------------------------------------------------------------ */

  function GeneralCategory(props) {
    const { summary, t } = props
    const env = summary && typeof summary.environment === 'object' && summary.environment !== null ? summary.environment : {}
    const capabilities = summary && typeof summary.capabilities === 'object' && summary.capabilities !== null ? summary.capabilities : null
    const counts = summary && typeof summary.counts === 'object' && summary.counts !== null ? summary.counts : {}
    const backups = summary?.counters?.backups
    const modules = Array.isArray(summary?.modules) ? summary.modules : []
    const items = [
      { label: t('overview.pluginVersion'), value: String(summary?.pluginVersion || env.pluginVersion || '') },
      { label: t('overview.dshVersion'), value: env.dshVersion ? `DSH ${env.dshVersion}` : '—' },
      { label: t('overview.profile'), value: String(env.profile || '—') },
      { label: t('overview.node'), value: String(env.node || '') },
      { label: t('overview.platform'), value: String(env.platform || '') },
      { label: t('overview.installDir'), value: env.installDir ? h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(env.installDir)) : '—' },
      { label: t('overview.cwd'), value: env.cwd ? h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(env.cwd)) : '—' },
      { label: t('overview.storageRoot'), value: env.storageRoot ? h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(env.storageRoot)) : '—' },
    ]
    const capsLine = capabilities !== null
      ? t('about.capabilitiesLine', {
          present: Number(capabilities.present ?? 0),
          total: Number(capabilities.total ?? 0),
          sessions: num(typeof counts.sessions === 'object' && counts.sessions !== null ? counts.sessions.count : counts.sessions),
          presets: num(typeof counts.presets === 'object' && counts.presets !== null ? counts.presets.count : counts.presets),
          backups: num(backups),
        })
      : ''
    return h(
      'div',
      { style: STACK },
      h(
        C.Card,
        { title: t('about.envTitle') },
        h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h(C.KeyValues, { items }),
          capsLine ? h('div', { style: { fontSize: 11, lineHeight: '16px', color: 'var(--acc-fg-weak)' } }, capsLine) : null,
        ),
      ),
      h(
        C.Card,
        { title: t('about.modulesTitle'), subtitle: `${modules.length}` },
        h(C.Table, {
          columns: [
            { key: 'id', label: t('about.colModule'), render: (row) => h('span', { className: 'acc-mono', style: { fontSize: 12 } }, String(row.id || '—')) },
            { key: 'state', label: t('about.colState'), render: (row) => h(C.Badge, { tone: row.state === 'FULL' ? 'success' : row.state === 'PARTIAL' ? 'warn' : 'danger' }, t(row.state === 'FULL' ? 'about.stateFull' : row.state === 'PARTIAL' ? 'about.statePartial' : 'about.stateBlocked')) },
            { key: 'methods', label: t('about.colMethods'), align: 'right', render: (row) => ACC.fmt.num(Number(row.methodCount || 0)) },
            { key: 'detail', label: t('about.colDetail'), truncate: true, render: (row) => h('span', { className: 'acc-muted', style: { fontSize: 11 } }, String(row.detail || '—')) },
          ],
          rows: modules,
          rowKey: 'id',
          empty: null,
        }),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Generic prefs draft form (scalar fields)                                 */
  /* ------------------------------------------------------------------------ */

  function sourceBadge(source, t) {
    const key = source === 'state' ? 'about.sourceState' : source === 'config' ? 'about.sourceConfig' : 'about.sourceDefault'
    return h(C.Badge, { tone: source === 'state' ? 'info' : 'neutral' }, t(key))
  }

  function usePrefsContext(prefsApi) {
    const { t, prefsState, reload, onSaved } = prefsApi
    const fields = prefsState?.data?.fields || {}
    return { t, fields, reload, onSaved }
  }

  function ScalarPrefsForm(props) {
    const { t, fields, onSaved } = usePrefsContext(props)
    const { spec, title, hint, topExtra, bottomExtra, prefsNonce, onReload } = props
    const [draft, setDraft] = useState({})
    const [saving, setSaving] = useState(false)
    const [savedFlag, setSavedFlag] = useState(false)
    const [error, setError] = useState(null)

    const signature = spec.map((item) => `${item.key}:${JSON.stringify(fields[item.key]?.value)}:${fields[item.key]?.hasOverride}`).join('|')
    useEffect(() => {
      const next = {}
      for (const item of spec) {
        const value = fields[item.key]?.value
        if (item.kind === 'bool') next[item.key] = value === true
        else if (item.kind === 'nullable-int') next[item.key] = value === null || value === undefined ? '' : String(value)
        else if (item.kind === 'text') next[item.key] = value === undefined || value === null ? '' : String(value)
        else next[item.key] = value === undefined || value === null ? '' : String(value)
      }
      setDraft(next)
      setError(null)
      setSavedFlag(false)
    }, [signature])

    const parseItem = (item) => {
      const raw = draft[item.key]
      if (item.kind === 'bool') return { ok: true, value: raw === true }
      if (item.kind === 'nullable-int') {
        if (String(raw ?? '').trim() === '') return { ok: true, value: null }
        const value = Number(String(raw).trim())
        if (!Number.isInteger(value) || value < item.min || value > item.max) return { ok: false }
        return { ok: true, value }
      }
      if (item.kind === 'text') return { ok: true, value: String(raw ?? '').trim() }
      const text = String(raw ?? '').trim()
      if (text === '') return { ok: false }
      const value = Number(text)
      if (!Number.isFinite(value) || (item.kind === 'int' && !Number.isInteger(value))) return { ok: false }
      if (typeof item.min === 'number' && value < item.min) return { ok: false }
      if (typeof item.max === 'number' && value > item.max) return { ok: false }
      return { ok: true, value }
    }

    const isDirty = spec.some((item) => {
      const parsed = parseItem(item)
      if (!parsed.ok) return true
      const saved = fields[item.key]?.value ?? (item.kind === 'nullable-int' ? null : item.kind === 'text' ? '' : null)
      return parsed.value !== saved
    })

    async function save() {
      if (saving) return
      const entries = {}
      for (const item of spec) {
        const parsed = parseItem(item)
        if (!parsed.ok) {
          setError({ message: t('usage.pricingInvalidNumber') })
          return
        }
        const saved = fields[item.key]?.value ?? (item.kind === 'nullable-int' ? null : item.kind === 'text' ? '' : null)
        if (parsed.value !== saved) entries[item.key] = parsed.value
      }
      if (Object.keys(entries).length === 0) return
      setSaving(true)
      setError(null)
      try {
        await ACC.api('prefs.set', { entries })
        setSavedFlag(true)
        if (typeof onReload === 'function') onReload()
        if (typeof onSaved === 'function') onSaved(Object.keys(entries))
      } catch (err) {
        setError(err)
      } finally {
        setSaving(false)
      }
    }

    async function resetOne(key) {
      if (saving) return
      setSaving(true)
      setError(null)
      try {
        await ACC.api('prefs.set', { reset: [key] })
        setSavedFlag(true)
        if (typeof onReload === 'function') onReload()
        if (typeof onSaved === 'function') onSaved([key])
      } catch (err) {
        setError(err)
      } finally {
        setSaving(false)
      }
    }

    return h(
      'div',
      { style: STACK },
      h(
        'section',
        { className: 'acc-card', style: { padding: 0 } },
        h(
          'div',
          { className: 'acc-card-head' },
          h('div', null, h('div', { style: { fontSize: 13, fontWeight: 500, color: 'var(--acc-fg)' } }, title), hint ? h('p', { style: { margin: '2px 0 0', fontSize: 11, color: 'var(--acc-fg-weak)', lineHeight: '16px' } }, hint) : null),
          savedFlag && !isDirty ? h('span', { style: { fontSize: 11, color: 'var(--acc-fg-weak)' } }, t('about.saved')) : null,
        ),
        h(
          'div',
          { style: { padding: '4px 12px 12px' } },
          topExtra || null,
          spec.map((item, index) => {
            const meta = fields[item.key] || {}
            const parsed = parseItem(item)
            const rowInvalid = !parsed.ok
            let control
            if (item.kind === 'bool') {
              control = h(
                'button',
                {
                  type: 'button',
                  role: 'switch',
                  'aria-checked': draft[item.key] === true,
                  'aria-label': t(item.labelKey),
                  className: `acc-btn${draft[item.key] === true ? ' acc-btn-primary' : ''}`,
                  onClick: () => { setDraft((prev) => ({ ...prev, [item.key]: !prev[item.key] })); setSavedFlag(false); setError(null) },
                },
                draft[item.key] === true ? t('temp.on') : t('temp.off'),
              )
            } else {
              control = h(
                'div',
                { className: 'acc-row', style: { gap: '6px' } },
                h('input', {
                  type: item.kind === 'text' ? 'text' : 'number',
                  className: 'acc-input',
                  style: { width: item.kind === 'text' ? '220px' : '96px' },
                  min: item.min,
                  max: item.max,
                  step: item.step ?? (item.kind === 'int' ? 1 : 'any'),
                  value: draft[item.key] ?? '',
                  'aria-label': t(item.labelKey),
                  'aria-invalid': rowInvalid,
                  placeholder: item.placeholderKey ? t(item.placeholderKey) : undefined,
                  onChange: (event) => { setDraft((prev) => ({ ...prev, [item.key]: event.target.value })); setSavedFlag(false); setError(null) },
                }),
                item.unitKey ? h('span', { style: { fontSize: 12, color: 'var(--acc-fg-weak)' } }, t(item.unitKey)) : null,
              )
            }
            return h(
              'div',
              {
                key: item.key,
                className: 'acc-pref-row',
                style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', padding: '9px 0', borderTop: index === 0 && !topExtra ? 'none' : '0.5px solid var(--acc-border)' },
              },
              h(
                'div',
                { style: { minWidth: 0, flex: '1 1 220px' } },
                h('div', { style: { fontSize: 12, fontWeight: 500, color: 'var(--acc-fg)' } }, t(item.labelKey)),
                item.hintKey ? h('div', { style: { fontSize: 11, lineHeight: '15px', color: 'var(--acc-fg-weak)', marginTop: '2px' } }, t(item.hintKey)) : null,
              ),
              h(
                'div',
                { className: 'acc-row', style: { gap: '6px', flexShrink: 0, flexWrap: 'wrap', justifyContent: 'flex-end' } },
                sourceBadge(meta.source, t),
                control,
                meta.hasOverride
                  ? h(C.Btn, { tone: 'ghost', disabled: saving, onClick: () => resetOne(item.key) }, t('about.reset'))
                  : null,
              ),
            )
          }),
          bottomExtra || null,
          error !== null ? h('div', { style: { marginTop: '8px' } }, h(C.Notice, { tone: 'danger' }, errorText(error, t('about.saveFailed')))) : null,
          h(
            'div',
            { className: 'acc-row', style: { justifyContent: 'flex-end', gap: '8px', marginTop: '8px' } },
            isDirty ? h('span', { style: { fontSize: 11, color: 'var(--acc-fg-weak)' } }, t('about.dirty')) : null,
            h(C.Btn, { tone: 'ghost', disabled: saving || !isDirty, onClick: () => {
              // Discard resets via reload of current persisted snapshot into local state.
              const next = {}
              for (const item of spec) {
                const value = fields[item.key]?.value
                next[item.key] = item.kind === 'bool' ? value === true : value === null || value === undefined ? '' : String(value)
              }
              setDraft(next)
              setError(null)
            } }, t('about.discard')),
            h(C.Btn, { tone: 'primary', disabled: saving || !isDirty, onClick: save }, saving ? t('common.loading') : t('about.save')),
          ),
        ),
      ),
    )
  }

  function errorText(error, fallback) {
    const message = error && error.message ? String(error.message) : ''
    const hint = error && error.hint ? String(error.hint) : ''
    return message.length > 0 ? (hint ? `${message} — ${hint}` : message) : fallback
  }

  /* ------------------------------------------------------------------------ */
  /* Pricing: scalar rules + peak window row editor + overrides modal          */
  /* ------------------------------------------------------------------------ */

  const DEFAULT_PEAK_WINDOWS = [
    { days: [1, 2, 3, 4, 5], fromMinutes: 60, toMinutes: 240 },
    { days: [1, 2, 3, 4, 5], fromMinutes: 360, toMinutes: 600 },
  ]

  function minutesToHHMM(mins) {
    const m = Math.max(0, Math.min(1440, Math.round(Number(mins) || 0)))
    return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  }

  function hhmmToMinutes(text) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim())
    if (!match) return null
    const h = Number(match[1])
    const m = Number(match[2])
    if (h > 24 || m > 59 || (h === 24 && m !== 0)) return null
    return h * 60 + m
  }

  function beijingRange(fromMinutes, toMinutes) {
    const fmt = (mins) => minutesToHHMM(((mins + 480) % 1440 + 1440) % 1440)
    return `${fmt(fromMinutes)}–${fmt(toMinutes)}`
  }

  function PeakWindowsEditor(props) {
    const { t, value, onChange } = props
    const isEmpty = !Array.isArray(value) || value.length === 0
    const rows = isEmpty ? DEFAULT_PEAK_WINDOWS : value
    return h(
      'div',
      { style: { padding: '10px 0', borderTop: '0.5px solid var(--acc-border)', display: 'flex', flexDirection: 'column', gap: '8px' } },
      h(
        'div',
        { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h('div', { style: { fontSize: 12, fontWeight: 500, color: 'var(--acc-fg)' } }, t('about.peakWindowsLabel')),
        h(C.Badge, { tone: isEmpty ? 'neutral' : 'info' }, isEmpty ? t('about.peakWindowsDefaultBadge') : t('about.peakWindowsCustomBadge')),
      ),
      h('div', { style: { fontSize: 11, lineHeight: '16px', color: 'var(--acc-fg-weak)' } }, t('about.peakWindowsHint')),
      rows.map((row, rowIndex) => h(
        'div',
        {
          key: rowIndex,
          style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '8px', border: '0.5px solid var(--acc-border)', borderRadius: 'var(--acc-radius-sm)' },
        },
        h(
          'div',
          { className: 'acc-row', style: { gap: '6px', flexWrap: 'wrap' } },
          Array.from({ length: 7 }, (_, idx) => idx + 1).map((day) => {
            const active = Array.isArray(row.days) && row.days.includes(day)
            return h(
              'button',
              {
                key: day,
                type: 'button',
                'aria-pressed': active,
                'aria-label': `UTC ${t('about.windowFrom')} ${t(`about.day${day}`)}`,
                className: `acc-tab${active ? ' is-active' : ''}`,
                onClick: () => {
                  const current = Array.isArray(row.days) ? row.days : []
                  const nextDays = active ? current.filter((d) => d !== day) : [...current, day].sort((a, b) => a - b)
                  if (nextDays.length === 0) return
                  const next = rows.map((r, i) => (i === rowIndex ? { ...r, days: nextDays } : r))
                  onChange(isEmpty ? DEFAULT_PEAK_WINDOWS.map((r) => ({ ...r })).map((r, i) => (i === rowIndex ? { ...r, days: nextDays } : r)) : next)
                },
              },
              t(`about.day${day}`),
            )
          }),
        ),
        h(
          'div',
          { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap' } },
          h('label', { style: { fontSize: 11, color: 'var(--acc-fg-weak)', display: 'flex', alignItems: 'center', gap: '4px' } },
            t('about.windowFrom'),
            h('input', {
              type: 'time',
              className: 'acc-input',
              value: minutesToHHMM(row.fromMinutes),
              'aria-label': `${t('about.windowFrom')} ${rowIndex + 1}`,
              onChange: (event) => {
                const mins = hhmmToMinutes(event.target.value)
                if (mins === null) return
                const base = isEmpty ? DEFAULT_PEAK_WINDOWS.map((r) => ({ ...r, days: [...r.days] })) : rows.map((r) => ({ ...r, days: [...(r.days || [])] }))
                base[rowIndex].fromMinutes = mins
                onChange(base)
              },
            }),
          ),
          h('label', { style: { fontSize: 11, color: 'var(--acc-fg-weak)', display: 'flex', alignItems: 'center', gap: '4px' } },
            t('about.windowTo'),
            h('input', {
              type: 'time',
              className: 'acc-input',
              value: minutesToHHMM(row.toMinutes),
              'aria-label': `${t('about.windowTo')} ${rowIndex + 1}`,
              onChange: (event) => {
                const mins = hhmmToMinutes(event.target.value)
                if (mins === null) return
                const base = isEmpty ? DEFAULT_PEAK_WINDOWS.map((r) => ({ ...r, days: [...r.days] })) : rows.map((r) => ({ ...r, days: [...(r.days || [])] }))
                base[rowIndex].toMinutes = mins
                onChange(base)
              },
            }),
          ),
          h('span', { style: { fontSize: 11, color: 'var(--acc-fg-weak)' } }, t('about.windowBeijing', { from: beijingRange(row.fromMinutes, row.toMinutes).split('–')[0], to: beijingRange(row.fromMinutes, row.toMinutes).split('–')[1] })),
          h(C.Btn, { tone: 'ghost', onClick: () => {
            const base = isEmpty ? DEFAULT_PEAK_WINDOWS.map((r) => ({ ...r, days: [...r.days] })) : rows.map((r) => ({ ...r, days: [...(r.days || [])] }))
            base.splice(rowIndex, 1)
            onChange(base)
          } }, t('about.deleteWindow')),
        ),
      )),
      h(
        'div',
        { className: 'acc-row', style: { gap: '8px' } },
        h(C.Btn, { tone: 'ghost', onClick: () => {
          const base = isEmpty ? DEFAULT_PEAK_WINDOWS.map((r) => ({ ...r, days: [...r.days] })) : rows.map((r) => ({ ...r, days: [...(r.days || [])] }))
          const last = base[base.length - 1] || { days: [1, 2, 3, 4, 5], fromMinutes: 600, toMinutes: 720 }
          base.push({ days: [...last.days], fromMinutes: Math.min(1380, last.toMinutes), toMinutes: Math.min(1440, last.toMinutes + 60) })
          onChange(base)
        } }, t('about.addWindow')),
        !isEmpty
          ? h(C.Btn, { tone: 'ghost', onClick: () => onChange([]) }, t('about.clearWindows'))
          : null,
      ),
    )
  }

  function PricingCategory(props) {
    const { prefsState, t, onReload, onSaved } = props
    const [modalOpen, setModalOpen] = useState(false)
    const [priceNonce, setPriceNonce] = useState(0)
    const pricesSummary = ACC.useAsync((context) => ACC.api('usage.prices', {}, context), [priceNonce])

    const priceSpec = [
      { key: 'usageBuiltinPrices', kind: 'bool', labelKey: 'about.f.usageBuiltinPrices', hintKey: 'about.h.usageBuiltinPrices' },
      { key: 'usageOffPeakRatio', kind: 'number', min: 0.1, max: 1, step: 0.05, labelKey: 'about.f.usageOffPeakRatio', hintKey: 'about.h.usageOffPeakRatio' },
      { key: 'usageOutlierFactor', kind: 'int', min: 2, max: 20, labelKey: 'about.f.usageOutlierFactor', hintKey: 'about.h.usageOutlierFactor' },
    ]
    const overrideCount = pricesSummary.data && Array.isArray(pricesSummary.data.overrides) ? pricesSummary.data.overrides.length : 0
    return h(
      'div',
      { style: STACK },
      h(PricingRulesForm, { t, prefsState, onReload, onSaved, spec: priceSpec, title: t('about.pricingPriceGroup') }),
      h(
        'section',
        { className: 'acc-card' },
        h('div', { className: 'acc-card-head', style: { borderBottom: 'none' } },
          h('div', { style: { fontSize: 12, fontWeight: 500, color: 'var(--acc-fg)' } }, t('about.overridesRowLabel')),
          h('div', { className: 'acc-row', style: { gap: '8px' } },
            h(C.Badge, { tone: overrideCount > 0 ? 'info' : 'neutral' }, ACC.fmt.num(overrideCount)),
            h(C.Btn, { tone: 'ghost', onClick: () => setModalOpen(true) }, t('about.overridesManage')),
          ),
        ),
      ),
      modalOpen
        ? h(
            C.Modal,
            { title: t('about.overridesModalTitle'), onClose: () => { setModalOpen(false); setPriceNonce((n) => n + 1) }, footer: h(C.Btn, { onClick: () => { setModalOpen(false); setPriceNonce((n) => n + 1) } }, t('common.close')) },
            h(ACC.usageSettings.PricingPanel, { t, onChanged: () => setPriceNonce((n) => n + 1) }),
          )
        : null,
    )
  }

  function PricingRulesForm(props) {
    const { t, prefsState, onReload, onSaved, spec, title } = props
    const fields = prefsState?.data?.fields || {}
    const [holidaysText, setHolidaysText] = useState('')
    const [windows, setWindows] = useState(null)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState(null)

    useEffect(() => {
      const h = fields.usagePeakHolidays?.value
      setHolidaysText(Array.isArray(h) ? h.join('\n') : '')
      const w = fields.usagePeakWindows?.value
      setWindows(Array.isArray(w) ? w.map((r) => ({ days: [...(r.days || [])], fromMinutes: r.fromMinutes, toMinutes: r.toMinutes })) : null)
    }, [prefsState?.data?.generatedAt])

    async function saveAll() {
      if (saving) return
      const holidays = holidaysText.split(/[\n,，\s]+/).map((s) => s.trim()).filter(Boolean)
      if (holidays.length > 366 || holidays.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d))) {
        setError({ message: t('about.h.usagePeakHolidays') })
        return
      }
      setSaving(true)
      setError(null)
      try {
        await ACC.api('prefs.set', { entries: { usagePeakHolidays: holidays, usagePeakWindows: windows || [] } })
        if (typeof onReload === 'function') onReload()
        if (typeof onSaved === 'function') onSaved(['usagePeakHolidays', 'usagePeakWindows'])
      } catch (err) {
        setError(err)
      } finally {
        setSaving(false)
      }
    }

    const currentHolidays = Array.isArray(fields.usagePeakHolidays?.value) ? fields.usagePeakHolidays.value.join('\n') : ''
    const currentWindows = JSON.stringify(Array.isArray(fields.usagePeakWindows?.value) ? fields.usagePeakWindows.value : [])
    const dirty = holidaysText.split(/[\n,，\s]+/).map((s) => s.trim()).filter(Boolean).join('\n') !== currentHolidays.split('\n').filter(Boolean).join('\n')
      || JSON.stringify(windows || []) !== currentWindows

    return h(
      'div',
      { style: STACK },
      h(ScalarPrefsForm, { t, fields, prefsState, spec, title, onReload, onSaved, prefsNonce: 0 }),
      h(
        'section',
        { className: 'acc-card', style: { padding: '10px 12px' } },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          h('label', { style: { fontSize: 12, fontWeight: 500, color: 'var(--acc-fg)' } },
            t('about.f.usagePeakHolidays'),
            h('textarea', {
              className: 'acc-textarea',
              rows: 3,
              style: { marginTop: '4px', width: '100%' },
              value: holidaysText,
              'aria-label': t('about.f.usagePeakHolidays'),
              placeholder: '2026-01-01',
              onChange: (event) => setHolidaysText(event.target.value),
            }),
          ),
          h('span', { style: { fontSize: 11, color: 'var(--acc-fg-weak)' } }, t('about.h.usagePeakHolidays')),
          h(PeakWindowsEditor, { t, value: windows || [], onChange: setWindows }),
          error !== null ? h(C.Notice, { tone: 'danger' }, errorText(error, t('about.saveFailed'))) : null,
          h(
            'div',
            { className: 'acc-row', style: { justifyContent: 'flex-end', gap: '8px' } },
            h(C.Btn, { tone: 'ghost', disabled: !dirty || saving, onClick: () => {
              setHolidaysText(currentHolidays)
              const w = fields.usagePeakWindows?.value
              setWindows(Array.isArray(w) ? w.map((r) => ({ ...r })) : [])
            } }, t('about.discard')),
            h(C.Btn, { tone: 'primary', disabled: !dirty || saving, onClick: saveAll }, saving ? t('common.loading') : t('about.save')),
          ),
        ),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Usage category (limits via prefs + LimitsEditor for maxLogBytes)          */
  /* ------------------------------------------------------------------------ */

  function UsageCategory(props) {
    const { prefsState, t, onReload, onSaved } = props
    const spec = [
      { key: 'usageRetentionDays', kind: 'int', min: 7, max: 730, unitKey: 'about.unitDays', labelKey: 'about.f.usageRetentionDays', hintKey: 'about.h.usageRetentionDays' },
      { key: 'usageReplayDays', kind: 'int', min: 1, max: 365, unitKey: 'about.unitDays', labelKey: 'about.f.usageReplayDays', hintKey: 'about.h.usageReplayDays' },
      { key: 'usageReplaySessions', kind: 'int', min: 1, max: 2000, unitKey: 'about.unitSessions', labelKey: 'about.f.usageReplaySessions', hintKey: 'about.h.usageReplaySessions' },
      { key: 'usageRecordsSessions', kind: 'int', min: 1, max: 200, unitKey: 'about.unitSessions', labelKey: 'about.f.usageRecordsSessions', hintKey: 'about.h.usageRecordsSessions' },
    ]
    return h(
      'div',
      { style: STACK },
      h(ScalarPrefsForm, { t, fields: prefsState.data.fields, prefsState, spec, title: t('about.usageGroup'), hint: t('about.usageGroupHint'), onReload, onSaved, prefsNonce: 0 }),
      h('section', { className: 'acc-card', style: { padding: '10px 12px' } }, h(ACC.usageSettings.LimitsEditor, { t })),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Quota category                                                            */
  /* ------------------------------------------------------------------------ */

  function QuotaCategory(props) {
    const { prefsState, t, onReload, onSaved } = props
    const fields = prefsState.data.fields
    const [jsonText, setJsonText] = useState('[]')
    const [jsonError, setJsonError] = useState('')
    const [saving, setSaving] = useState(false)
    const [catalogOpen, setCatalogOpen] = useState(false)

    useEffect(() => {
      const value = fields.quotaProviders?.value
      setJsonText(JSON.stringify(Array.isArray(value) ? value : [], null, 2))
      setJsonError('')
    }, [prefsState.data.generatedAt])

    const spec = [
      { key: 'quotaAutoDetect', kind: 'bool', labelKey: 'about.f.quotaAutoDetect', hintKey: 'about.h.quotaAutoDetect' },
      { key: 'quotaDetectLocalLogins', kind: 'bool', labelKey: 'about.f.quotaDetectLocalLogins', hintKey: 'about.h.quotaDetectLocalLogins' },
      { key: 'quotaCacheSeconds', kind: 'int', min: 0, max: 3600, unitKey: 'about.unitSeconds', labelKey: 'about.f.quotaCacheSeconds', hintKey: 'about.h.quotaCacheSeconds' },
      { key: 'quotaProxy', kind: 'text', labelKey: 'about.f.quotaProxy', hintKey: 'about.h.quotaProxy' },
    ]

    async function saveProviders() {
      if (saving) return
      let parsed
      try {
        parsed = JSON.parse(jsonText)
      } catch {
        setJsonError(t('about.invalidJson'))
        return
      }
      if (!Array.isArray(parsed)) {
        setJsonError(t('about.invalidJson'))
        return
      }
      setSaving(true)
      setJsonError('')
      try {
        await ACC.api('prefs.set', { entries: { quotaProviders: parsed } })
        if (typeof onReload === 'function') onReload()
        if (typeof onSaved === 'function') onSaved(['quotaProviders'])
      } catch (err) {
        setJsonError(errorText(err, t('about.saveFailed')))
      } finally {
        setSaving(false)
      }
    }

    return h(
      'div',
      { style: STACK },
      h(ScalarPrefsForm, { t, fields, prefsState, spec, title: t('about.quotaGroup'), hint: t('about.quotaGroupHint'), onReload, onSaved, prefsNonce: 0 }),
      h(
        'section',
        { className: 'acc-card', style: { padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: { fontSize: 12, fontWeight: 500, color: 'var(--acc-fg)' } }, t('about.quotaProvidersTitle')),
        h('div', { style: { fontSize: 11, lineHeight: '16px', color: 'var(--acc-fg-weak)' } }, t('about.quotaProvidersHint')),
        h('textarea', {
          className: 'acc-textarea',
          rows: 6,
          value: jsonText,
          'aria-label': t('about.quotaProvidersTitle'),
          placeholder: t('about.quotaProvidersPlaceholder'),
          spellCheck: 'false',
          style: { width: '100%', fontFamily: 'var(--acc-mono, monospace)', fontSize: 12 },
          onChange: (event) => { setJsonText(event.target.value); setJsonError('') },
        }),
        jsonError ? h(C.Notice, { tone: 'danger' }, jsonError) : null,
        h('div', { className: 'acc-row', style: { gap: '8px' } },
          h(C.Btn, { tone: 'ghost', onClick: () => {
            try { setJsonText(JSON.stringify(JSON.parse(jsonText), null, 2)); setJsonError('') } catch { setJsonError(t('about.invalidJson')) }
          } }, t('about.formatJson')),
          h(C.Btn, { tone: 'primary', disabled: saving, onClick: saveProviders }, saving ? t('common.loading') : t('about.save')),
          fields.quotaProviders?.hasOverride
            ? h(C.Btn, { tone: 'ghost', disabled: saving, onClick: async () => {
                await ACC.api('prefs.set', { reset: ['quotaProviders'] })
                if (typeof onReload === 'function') onReload()
              } }, t('about.reset'))
            : null,
        ),
      ),
      h(
        'div',
        { style: { border: '0.5px solid var(--acc-border)', borderRadius: 'var(--acc-radius)' } },
        h(
          'button',
          { type: 'button', className: 'acc-disclosure-head', 'aria-expanded': catalogOpen, onClick: () => setCatalogOpen(!catalogOpen), style: { width: '100%', background: 'none', border: 0, textAlign: 'left' } },
          h('span', { 'aria-hidden': 'true', className: 'acc-muted', style: { marginRight: '6px' } }, catalogOpen ? '▾' : '▸'),
          h('span', { style: { fontSize: 12 } }, t('about.quotaCatalogLabel')),
        ),
        catalogOpen ? h('div', { style: { padding: '0 12px 10px' } }, h(ACC.usageSettings.QuotaCatalog, { t })) : null,
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* System / Advanced & Backup                                                */
  /* ------------------------------------------------------------------------ */

  function SystemCategory(props) {
    const { prefsState, t, onReload, onSaved, onGoTools } = props
    const spec = [
      { key: 'maxBackups', kind: 'int', min: 1, max: 200, unitKey: 'about.unitBackups', labelKey: 'about.f.maxBackups', hintKey: 'about.h.maxBackups' },
      { key: 'cacheTtlMs', kind: 'nullable-int', min: 0, max: 3_600_000, unitKey: 'about.unitMs', placeholderKey: 'about.cacheDefaultPlaceholder', labelKey: 'about.f.cacheTtlMs', hintKey: 'about.h.cacheTtlMs' },
      { key: 'remoteProxy', kind: 'text', labelKey: 'about.f.remoteProxy', hintKey: 'about.h.remoteProxy' },
    ]
    return h(
      'div',
      { style: STACK },
      h(ScalarPrefsForm, { t, fields: prefsState.data.fields, prefsState, spec, title: t('about.systemGroup'), onReload, onSaved, prefsNonce: 0 }),
      h(
        'section',
        { className: 'acc-card', style: { padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '8px' } },
        h('div', { style: { fontSize: 12, fontWeight: 500, color: 'var(--acc-fg)' } }, t('about.systemShortcutsTitle')),
        h('div', { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, h('span', { style: { fontSize: 12 } }, t('about.goRuntimeExport')), h(C.Btn, { tone: 'ghost', onClick: () => onGoTools('runtime') }, t('about.jumpTools'))),
        h('div', { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, h('span', { style: { fontSize: 12 } }, t('about.goWorkspace')), h(C.Btn, { tone: 'ghost', onClick: () => onGoTools('workspace') }, t('about.jumpTools'))),
        h('div', { className: 'acc-row', style: { justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } }, h('span', { style: { fontSize: 12 } }, t('about.goRemoteToken')), h(C.Btn, { tone: 'ghost', onClick: () => onGoTools('remote') }, t('about.jumpTools'))),
        h('div', { style: { fontSize: 12, lineHeight: '18px', color: 'var(--acc-fg-weak)' } }, t('about.usageNavHint')),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Toolbox category (reuses More panels without the duplicate Instructions)  */
  /* ------------------------------------------------------------------------ */

  function ToolboxCategory(props) {
    const { t, subTab, onSubTab } = props
    const panels = ACC.morePanels || {}
    const map = {
      tools: panels.ToolsPanel,
      runtime: panels.RuntimePanel,
      sessions: panels.SessionsPanel,
      workspace: panels.WorkspacePanel,
      remote: panels.RemotePanel,
    }
    const Active = map[subTab] || map.tools
    return h(
      'div',
      { style: STACK },
      h(
        'div',
        { className: 'acc-tabs acc-subtabs', role: 'group', 'aria-label': t('about.cat.tools') },
        TOOL_TABS.map((tab) => h(
          'button',
          { key: tab.id, type: 'button', className: `acc-tab${subTab === tab.id ? ' is-active' : ''}`, 'aria-pressed': subTab === tab.id, onClick: () => onSubTab(tab.id) },
          t(tab.labelKey),
        )),
      ),
      Active ? h(Active, { key: subTab, t }) : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Page shell                                                               */
  /* ------------------------------------------------------------------------ */

  function AboutPage(props) {
    const { t, navigate } = props
    const [category, setCategory] = useState('general')
    const [toolSub, setToolSub] = useState('tools')
    const [prefsNonce, setPrefsNonce] = useState(0)
    const summary = ACC.useAsync((context) => ACC.api('overview.summary', {}, context), [prefsNonce])
    const prefsState = ACC.useAsync((context) => ACC.api('prefs.get', {}, context), [prefsNonce])
    const reloadAll = useCallback(() => setPrefsNonce((n) => n + 1), [])

    let body = null
    if (category === 'general') {
      body = summary.data
        ? h(GeneralCategory, { summary: summary.data, t })
        : summary.status === 'error'
          ? h(C.ErrorBox, { error: summary.error, onRetry: reloadAll, label: t('about.loadFailed') })
          : h(C.Loading, { label: t('about.loading') })
    } else if (category === 'model') {
      body = h(
        'div',
        { style: STACK },
        h('p', { style: { margin: 0, fontSize: 12, color: 'var(--acc-fg-weak)' } }, t('about.modelGroupHint')),
        ACC.settingsCards?.ModelsTemperatureCard ? h(ACC.settingsCards.ModelsTemperatureCard, { t }) : null,
        ACC.settingsCards?.ModelsTimezoneCard ? h(ACC.settingsCards.ModelsTimezoneCard, { t }) : null,
      )
    } else if (category === 'tools') {
      body = h(ToolboxCategory, { t, subTab: toolSub, onSubTab: setToolSub })
    } else {
      const shared = { t, prefsState, onReload: reloadAll, onSaved: reloadAll }
      body = !prefsState.data
        ? prefsState.status === 'error'
          ? h(C.ErrorBox, { error: prefsState.error, onRetry: reloadAll, label: t('about.prefsFailed') })
          : h(C.Loading, { label: t('about.prefsLoading') })
        : category === 'usage'
          ? h(UsageCategory, shared)
          : category === 'pricing'
            ? h(PricingCategory, shared)
            : category === 'quota'
              ? h(QuotaCategory, shared)
              : h(SystemCategory, { ...shared, onGoTools: (sub) => { setToolSub(sub); setCategory('tools') } })
    }

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px', paddingTop: '4px', minWidth: 0 } },
      summary.data
        ? h(AboutHero, { summary: summary.data, t, navigate, onRefresh: reloadAll, refreshing: summary.status === 'loading' })
        : null,
      h(
        'div',
        { className: 'acc-about-layout' },
        h(
          'nav',
          { className: 'acc-about-nav', role: 'group', 'aria-label': t('about.catAria') },
          CATEGORIES.map((item) => h(
            'button',
            {
              key: item.id,
              type: 'button',
              'aria-pressed': category === item.id,
              className: `acc-about-nav-btn${category === item.id ? ' is-active' : ''}`,
              onClick: () => setCategory(item.id),
            },
            t(item.labelKey),
          )),
        ),
        h('div', { className: 'acc-about-pane' }, body),
      ),
    )
  }

  ACC.registerPage({
    id: 'about',
    titleKey: 'nav.about',
    descriptionKey: 'nav.desc.about',
    order: 10,
    render: (props) => h(AboutPage, props),
  })
})()
