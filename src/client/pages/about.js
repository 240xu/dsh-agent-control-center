/* "Settings & About" page — single integrated home for plugin identity,
 * runtime/module status and all editable plugin settings.
 *
 * Top: compact Hero identity bar (name, version, module readiness, DSH/Profile,
 * today usage, quick links). Below: horizontal category tabs + content pane.
 * Settings categories use one unified PrefsForm with incremental drafts and a
 * single sticky save bar posting `prefs.set({ entries, reset })` atomically.
 */
(function aboutPage() {
  const h = React.createElement
  const { useState, useEffect, useCallback, useRef } = React
  const C = ACC.components
  const Fragment = React.Fragment
  const STACK = { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 }

  const CATEGORIES = [
    { id: 'model', labelKey: 'about.cat.model' },
    { id: 'usage', labelKey: 'about.cat.usage' },
    { id: 'pricing', labelKey: 'about.cat.pricing' },
    { id: 'quota', labelKey: 'about.cat.quota' },
    { id: 'system', labelKey: 'about.cat.system' },
    { id: 'tools', labelKey: 'about.cat.tools' },
    { id: 'env', labelKey: 'about.cat.env' },
  ]

  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  function errorText(error, fallback) {
    const message = error && error.message ? String(error.message) : ''
    const hint = error && error.hint ? String(error.hint) : ''
    return message.length > 0 ? (hint ? `${message} — ${hint}` : message) : fallback
  }

  function num(value) {
    return ACC.fmt.num(Number(value || 0))
  }

  /* ------------------------------------------------------------------------ */
  /* Draft conversion, validation and comparison helpers                       */
  /* ------------------------------------------------------------------------ */

  function canonical(value) {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
    if (value !== null && typeof value === 'object') {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
    }
    return JSON.stringify(value === undefined ? null : value)
  }

  function valuesEqual(left, right) {
    return canonical(left) === canonical(right)
  }

  function defaultToDraft(item, value) {
    if (typeof item.toDraft === 'function') return item.toDraft(value)
    switch (item.kind) {
      case 'bool':
        return value === true
      case 'mib-int': {
        const amount = Number(value)
        return Number.isFinite(amount) ? String(amount / 1048576) : ''
      }
      case 'date-list':
        return Array.isArray(value) ? value.join('\n') : ''
      case 'peak-windows':
        return Array.isArray(value)
          ? value.map((row) => ({
              days: Array.isArray(row?.days) ? [...row.days] : [],
              fromMinutes: Number(row?.fromMinutes),
              toMinutes: Number(row?.toMinutes),
            }))
          : []
      case 'json-array':
        return JSON.stringify(Array.isArray(value) ? value : [], null, 2)
      case 'int':
      case 'number':
        return value === null || value === undefined ? '' : String(value)
      default:
        return value === undefined || value === null ? '' : String(value)
    }
  }

  function daysInMonth(year, month) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
    return [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] || 0
  }

  function isValidDateText(text) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
    if (!match) return false
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    if (year < 1 || month < 1 || month > 12 || day < 1) return false
    return day <= daysInMonth(year, month)
  }

  function defaultFromDraft(item, draft, t) {
    if (typeof item.fromDraft === 'function') return item.fromDraft(draft, t)
    if (item.kind === 'bool') return { ok: true, value: draft === true }
    if (item.kind === 'text') {
      const value = String(draft ?? '').trim()
      if (item.key === 'quotaProxy' && value.length > 0 && !/^https?:\/\//i.test(value)) {
        return { ok: false, message: t('about.errProxy') }
      }
      return { ok: true, value }
    }
    if (item.kind === 'mib-int') {
      const text = String(draft ?? '').trim()
      const value = Number(text)
      if (text === '' || !Number.isFinite(value) || value < (item.min ?? 1) || value > (item.max ?? 4096)) {
        return { ok: false, message: t('about.errIntRange', { min: item.min, max: item.max }) }
      }
      const bytes = Math.round(value * 1048576)
      if (item.minBytes !== undefined && bytes < item.minBytes) return { ok: false, message: t('about.errIntRange', { min: item.min, max: item.max }) }
      return { ok: true, value: bytes }
    }
    if (item.kind === 'int') {
      const text = String(draft ?? '').trim()
      const value = Number(text)
      if (text === '' || !Number.isInteger(value) || (typeof item.min === 'number' && value < item.min) || (typeof item.max === 'number' && value > item.max)) {
        return { ok: false, message: t('about.errIntRange', { min: item.min, max: item.max }) }
      }
      return { ok: true, value: item.kind === 'mib-int' ? value * 1048576 : value }
    }
    if (item.kind === 'number') {
      const text = String(draft ?? '').trim()
      const value = Number(text)
      if (text === '' || !Number.isFinite(value) || (typeof item.min === 'number' && value < item.min) || (typeof item.max === 'number' && value > item.max)) {
        return { ok: false, message: t('about.errNumRange', { min: item.min, max: item.max }) }
      }
      return { ok: true, value }
    }
    if (item.kind === 'date-list') {
      const list = String(draft ?? '').split(/[\n,，\s]+/).map((part) => part.trim()).filter(Boolean)
      if (list.length > 366 || list.some((entry) => !isValidDateText(entry))) {
        return { ok: false, message: t('about.errDate') }
      }
      return { ok: true, value: list }
    }
    if (item.kind === 'json-array') {
      let parsed
      try {
        parsed = JSON.parse(String(draft ?? ''))
      } catch {
        return { ok: false, message: t('about.errJson') }
      }
      if (!Array.isArray(parsed)) return { ok: false, message: t('about.errJson') }
      return { ok: true, value: parsed }
    }
    if (item.kind === 'peak-windows') {
      const rows = Array.isArray(draft) ? draft : []
      if (rows.length > 12) return { ok: false, message: t('about.errWindow') }
      const normalized = []
      for (const row of rows) {
        const days = Array.isArray(row?.days)
          ? [...new Set(row.days.filter((day) => Number.isInteger(day) && day >= 1 && day <= 7))].sort((a, b) => a - b)
          : []
        const from = Number(row?.fromMinutes)
        const to = Number(row?.toMinutes)
        if (days.length === 0 || !Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > 1440 || from >= to) {
          return { ok: false, message: t('about.errWindow') }
        }
        normalized.push({ days, fromMinutes: from, toMinutes: to })
      }
      return { ok: true, value: normalized }
    }
    return { ok: true, value: draft }
  }

  /* ------------------------------------------------------------------------ */
  /* Hero                                                                      */
  /* ------------------------------------------------------------------------ */

  function AboutHero(props) {
    const { summary, t, navigate, onRefresh, refreshing } = props
    const env = isRecord(summary?.environment) ? summary.environment : {}
    const modules = Array.isArray(summary?.modules) ? summary.modules : []
    const fullCount = modules.filter((m) => m !== null && typeof m === 'object' && m.state === 'FULL').length
    const badCount = Math.max(0, modules.length - fullCount)
    const allFull = modules.length > 0 && badCount === 0
    const version = String(summary?.pluginVersion || env.pluginVersion || '')
    const usageToday = isRecord(summary?.usageToday) ? summary.usageToday : {}
    const usageTokens = usageToday?.totals?.totalTokens ?? usageToday?.totalTokens ?? 0
    const todayAvailable = usageToday.available !== false && Object.keys(usageToday).length > 0
    const costValue = typeof usageToday.cost === 'number' && Number.isFinite(usageToday.cost) ? usageToday.cost : null
    const costCurrency = typeof usageToday.currency === 'string' && usageToday.currency.length > 0 ? usageToday.currency : 'USD'
    const parts = []
    if (env.dshVersion) parts.push(t('about.env.dsh', { version: env.dshVersion }))
    if (env.profile) parts.push(t('about.env.profile', { profile: env.profile }))
    if (todayAvailable) {
      parts.push(t('about.heroToday', { tokens: num(usageTokens) }))
      if (costValue !== null) parts.push(t('about.heroCost', { cost: ACC.fmt.money(costValue, costCurrency) }))
    }

    return h(
      'section',
      { className: 'acc-about-hero', 'aria-label': t('nav.about') },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px 12px', flexWrap: 'wrap', minWidth: 0 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'nowrap', minWidth: 0 } },
          h('span', { className: 'acc-about-logo', 'aria-hidden': 'true' }, h(C.Icon, { name: 'console', size: 16 })),
          h('span', { style: { fontSize: 13, fontWeight: 500, color: 'var(--acc-fg)', whiteSpace: 'nowrap' } }, t('nav.title')),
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
          { className: 'acc-row', style: { gap: '6px', flexWrap: 'wrap', flexShrink: 0 } },
          h(C.Btn, { tone: 'ghost', icon: 'retry', disabled: refreshing === true, onClick: onRefresh, ariaLabel: t('about.refresh'), title: t('about.refresh') }, t('common.refresh')),
          h(C.Btn, { tone: 'ghost', onClick: () => navigate('agents') }, t('about.openAgents')),
          h(C.Btn, { tone: 'ghost', onClick: () => navigate('diagnostics') }, t('about.openDiag')),
        ),
      ),
      parts.length > 0
        ? h('div', { style: { fontSize: 11, lineHeight: '16px', color: 'var(--acc-fg-weak)' } }, parts.join(' · '))
        : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Peak windows controlled editor                                            */
  /* ------------------------------------------------------------------------ */

  const DEFAULT_PEAK_WINDOWS = [
    { days: [1, 2, 3, 4, 5], fromMinutes: 60, toMinutes: 240 },
    { days: [1, 2, 3, 4, 5], fromMinutes: 360, toMinutes: 600 },
  ]

  function cloneWindows(rows) {
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      days: Array.isArray(row?.days) ? [...row.days] : [],
      fromMinutes: Number(row?.fromMinutes) || 0,
      toMinutes: Number(row?.toMinutes) || 0,
    }))
  }

  function minutesToHHMM(mins) {
    const value = Math.max(0, Math.min(1440, Math.round(Number(mins) || 0)))
    return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`
  }

  function hhmmToMinutes(text) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(text ?? '').trim())
    if (!match) return null
    const hours = Number(match[1])
    const minutes = Number(match[2])
    if (hours > 24 || minutes > 59 || (hours === 24 && minutes !== 0)) return null
    return hours * 60 + minutes
  }

  function beijingRange(fromMinutes, toMinutes) {
    const wrap = (mins) => minutesToHHMM((((mins + 480) % 1440) + 1440) % 1440)
    return `${wrap(fromMinutes)}–${wrap(toMinutes)}`
  }

  function PeakWindowsEditor(props) {
    const { t, value, onChange, inputRef } = props
    const rows = Array.isArray(value) ? value : []
    const isEmpty = rows.length === 0
    const displayRows = isEmpty ? DEFAULT_PEAK_WINDOWS : rows
    const baseRows = () => (isEmpty ? cloneWindows(DEFAULT_PEAK_WINDOWS) : cloneWindows(rows))
    let firstInputRef = true

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '8px', width: '100%', minWidth: 0 } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
        h(C.Badge, { tone: isEmpty ? 'neutral' : 'info' }, isEmpty ? t('about.peakWindowsDefaultBadge') : t('about.peakWindowsCustomBadge')),
      ),
      displayRows.map((row, rowIndex) => h(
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
                'aria-label': t(`about.day${day}`),
                className: `acc-tab${active ? ' is-active' : ''}`,
                onClick: () => {
                  const current = Array.isArray(row.days) ? row.days : []
                  const nextDays = active ? current.filter((entry) => entry !== day) : [...current, day].sort((a, b) => a - b)
                  const base = baseRows()
                  base[rowIndex] = { ...base[rowIndex], days: nextDays }
                  onChange(base)
                },
              },
              t(`about.day${day}`),
            )
          }),
        ),
        h(
          'div',
          { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap' } },
          h(
            'label',
            { style: { fontSize: 11, color: 'var(--acc-fg-weak)', display: 'flex', alignItems: 'center', gap: '4px' } },
            t('about.windowFrom'),
            h('input', {
              type: 'time',
              className: 'acc-input',
              value: minutesToHHMM(row.fromMinutes),
              'aria-label': `${t('about.windowFrom')} ${rowIndex + 1}`,
              ref: (node) => {
                if (firstInputRef && typeof inputRef === 'function') {
                  firstInputRef = false
                  inputRef(node)
                }
              },
              onChange: (event) => {
                const mins = hhmmToMinutes(event.target.value)
                if (mins === null) return
                const base = baseRows()
                base[rowIndex] = { ...base[rowIndex], fromMinutes: mins }
                onChange(base)
              },
            }),
          ),
          h(
            'label',
            { style: { fontSize: 11, color: 'var(--acc-fg-weak)', display: 'flex', alignItems: 'center', gap: '4px' } },
            t('about.windowTo'),
            h('input', {
              type: 'time',
              className: 'acc-input',
              value: minutesToHHMM(row.toMinutes),
              'aria-label': `${t('about.windowTo')} ${rowIndex + 1}`,
              onChange: (event) => {
                const mins = hhmmToMinutes(event.target.value)
                if (mins === null) return
                const base = baseRows()
                base[rowIndex] = { ...base[rowIndex], toMinutes: mins }
                onChange(base)
              },
            }),
          ),
          h(
            'span',
            { style: { fontSize: 11, color: 'var(--acc-fg-weak)' } },
            (() => {
              const range = beijingRange(row.fromMinutes, row.toMinutes).split('–')
              return t('about.windowBeijing', { from: range[0], to: range[1] })
            })(),
          ),
          h(
            C.Btn,
            {
              tone: 'ghost',
              onClick: () => {
                const base = baseRows()
                base.splice(rowIndex, 1)
                onChange(base)
              },
            },
            t('about.deleteWindow'),
          ),
        ),
      )),
      h(
        'div',
        { className: 'acc-row', style: { gap: '8px' } },
        h(
          C.Btn,
          {
            tone: 'ghost',
            onClick: () => {
              const base = baseRows()
              const last = base[base.length - 1] || { days: [1, 2, 3, 4, 5], fromMinutes: 600, toMinutes: 720 }
              base.push({ days: [...last.days], fromMinutes: Math.min(1380, last.toMinutes), toMinutes: Math.min(1440, last.toMinutes + 60) })
              onChange(base)
            },
          },
          t('about.addWindow'),
        ),
        !isEmpty ? h(C.Btn, { tone: 'ghost', onClick: () => onChange([]) }, t('about.clearWindows')) : null,
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Unified PrefsForm — incremental draft + single sticky save bar            */
  /* ------------------------------------------------------------------------ */

  function PrefsForm(props) {
    const { categoryId, t, fields, spec, title, hint, notices, onSavedView, onDirtyChange, advancedLabelKey, advancedHint } = props
    const [edits, setEdits] = useState({})
    const [pendingReset, setPendingReset] = useState({})
    const [rowErrors, setRowErrors] = useState({})
    const [saving, setSaving] = useState(false)
    const [savedFlag, setSavedFlag] = useState(false)
    const [error, setError] = useState(null)
    const [advancedUserOpen, setAdvancedUserOpen] = useState(null)
    const fieldRefs = useRef({})

    const metaOf = (item) => (isRecord(fields[item.key]) ? fields[item.key] : {})
    const draftOf = (item) => {
      const meta = metaOf(item)
      if (Object.prototype.hasOwnProperty.call(edits, item.key)) return edits[item.key]
      if (pendingReset[item.key] === true) return defaultToDraft(item, meta.defaultValue)
      return defaultToDraft(item, meta.value)
    }
    const parsedOf = (item) => defaultFromDraft(item, draftOf(item), t)
    const rowDirty = (item) => {
      if (pendingReset[item.key] === true) return true
      if (!Object.prototype.hasOwnProperty.call(edits, item.key) && metaOf(item).value === undefined) return false
      const parsed = parsedOf(item)
      if (!parsed.ok) return true
      return !valuesEqual(parsed.value, metaOf(item).value)
    }
    const dirty = spec.some((item) => rowDirty(item))
    const mainItems = spec.filter((item) => item.advanced !== true)
    const advancedItems = spec.filter((item) => item.advanced === true)
    const overriddenAdvanced = advancedItems.filter((item) => metaOf(item).hasOverride === true || pendingReset[item.key] === true || Object.prototype.hasOwnProperty.call(edits, item.key)).length
    const advancedOpen = advancedUserOpen === null ? overriddenAdvanced > 0 : advancedUserOpen

    useEffect(() => {
      if (typeof onDirtyChange === 'function') onDirtyChange(categoryId, dirty)
    }, [categoryId, dirty, onDirtyChange])

    function clearRowError(key) {
      setRowErrors((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, key)) return prev
        const next = { ...prev }
        delete next[key]
        return next
      })
    }

    function setDraftValue(item, next) {
      setEdits((prev) => ({ ...prev, [item.key]: next }))
      setPendingReset((prev) => {
        if (prev[item.key] !== true) return prev
        const copy = { ...prev }
        delete copy[item.key]
        return copy
      })
      clearRowError(item.key)
      setSavedFlag(false)
      setError(null)
    }

    function requestReset(item) {
      setEdits((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, item.key)) return prev
        const copy = { ...prev }
        delete copy[item.key]
        return copy
      })
      setPendingReset((prev) => ({ ...prev, [item.key]: true }))
      clearRowError(item.key)
      setSavedFlag(false)
      setError(null)
    }

    function cancelReset(item) {
      setPendingReset((prev) => {
        if (prev[item.key] !== true) return prev
        const copy = { ...prev }
        delete copy[item.key]
        return copy
      })
      setSavedFlag(false)
      setError(null)
    }

    function discard() {
      setEdits({})
      setPendingReset({})
      setRowErrors({})
      setSavedFlag(false)
      setError(null)
    }

    async function save() {
      if (saving) return
      const errors = {}
      let firstErrorKey = null
      spec.forEach((item) => {
        const isReset = pendingReset[item.key] === true
        if (!isReset && !rowDirty(item)) return
        if (isReset) return
        const parsed = parsedOf(item)
        if (!parsed.ok) {
          errors[item.key] = parsed.message
          if (firstErrorKey === null) firstErrorKey = item.key
        }
      })
      if (Object.keys(errors).length > 0) {
        setRowErrors(errors)
        setError(null)
        const target = firstErrorKey !== null ? fieldRefs.current[firstErrorKey] : null
        if (target && typeof target.focus === 'function') {
          try { target.focus() } catch { /* focus is best-effort */ }
        }
        return
      }
      const entries = {}
      const reset = []
      spec.forEach((item) => {
        if (pendingReset[item.key] === true) {
          const meta = metaOf(item)
          if (meta.source === 'config' && !meta.hasOverride && !valuesEqual(meta.defaultValue, meta.value)) {
            entries[item.key] = meta.defaultValue
          } else {
            reset.push(item.key)
          }
          return
        }
        if (!rowDirty(item)) return
        const parsed = parsedOf(item)
        if (!parsed.ok) return
        if (!valuesEqual(parsed.value, metaOf(item).value)) entries[item.key] = parsed.value
      })
      if (reset.length === 0 && Object.keys(entries).length === 0) {
        setEdits({})
        setPendingReset({})
        setRowErrors({})
        setSavedFlag(true)
        setError(null)
        return
      }
      setSaving(true)
      setError(null)
      setRowErrors({})
      try {
        const view = await ACC.api('prefs.set', { entries, reset })
        setEdits({})
        setPendingReset({})
        setRowErrors({})
        setSavedFlag(true)
        if (typeof onSavedView === 'function') onSavedView(view)
      } catch (err) {
        setError(err)
      } finally {
        setSaving(false)
      }
    }

    function renderControl(item) {
      const meta = metaOf(item)
      const draft = draftOf(item)
      const rowError = rowErrors[item.key]
      const setValue = (next) => setDraftValue(item, next)
      const fieldRef = (node) => { fieldRefs.current[item.key] = node }
      if (typeof item.renderControl === 'function') {
        return item.renderControl({ item, t, meta, value: draft, onChange: setValue, inputRef: fieldRef, error: rowError })
      }
      if (item.kind === 'bool') {
        return h(
          'button',
          {
            type: 'button',
            role: 'switch',
            'aria-checked': draft === true,
            'aria-label': t(item.labelKey),
            className: `acc-btn${draft === true ? ' acc-btn-primary' : ''}`,
            onClick: () => setValue(draft !== true),
          },
          draft === true ? t('temp.on') : t('temp.off'),
        )
      }
      if (item.kind === 'peak-windows') {
        return h(PeakWindowsEditor, { t, value: draft, onChange: setValue, inputRef: fieldRef })
      }
      if (item.kind === 'date-list') {
        return h('textarea', {
          className: 'acc-textarea',
          rows: 3,
          style: { width: '220px', maxWidth: '100%' },
          value: draft ?? '',
          'aria-label': t(item.labelKey),
          'aria-invalid': rowError ? true : undefined,
          'aria-describedby': rowError ? `pref-err-${item.key}` : undefined,
          placeholder: '2026-01-01',
          ref: fieldRef,
          onChange: (event) => setValue(event.target.value),
        })
      }
      if (item.kind === 'json-array') {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '6px', width: '100%', minWidth: 0 } },
          h('textarea', {
            className: 'acc-textarea',
            rows: 6,
            value: draft ?? '',
            'aria-label': t(item.labelKey),
            'aria-invalid': rowError ? true : undefined,
            'aria-describedby': rowError ? `pref-err-${item.key}` : undefined,
            placeholder: item.placeholderKey ? t(item.placeholderKey) : undefined,
            spellCheck: 'false',
            ref: fieldRef,
            style: { width: '100%', minWidth: '220px', fontSize: 12 },
            onChange: (event) => setValue(event.target.value),
          }),
          h(
            C.Btn,
            {
              tone: 'ghost',
              onClick: () => {
                try {
                  const formatted = JSON.stringify(JSON.parse(String(draft ?? '')), null, 2)
                  setValue(formatted)
                } catch {
                  setRowErrors((prev) => ({ ...prev, [item.key]: t('about.errJson') }))
                  setSavedFlag(false)
                }
              },
            },
            t('about.formatJson'),
          ),
        )
      }
      const unit = typeof item.unitFor === 'function' ? item.unitFor(draft) : (item.unitKey ? t(item.unitKey) : '')
      return h(
        'div',
        { className: 'acc-row', style: { gap: '6px' } },
        h('input', {
          type: item.kind === 'text' ? 'text' : 'number',
          className: `acc-input${item.kind === 'text' ? ' acc-input-wide' : ''}`,
          min: item.min,
          max: item.max,
          step: item.step ?? ((item.kind === 'int' || item.kind === 'mib-int') ? 1 : 'any'),
          value: draft ?? '',
          'aria-label': t(item.labelKey),
          'aria-invalid': rowError ? true : undefined,
          'aria-describedby': rowError ? `pref-err-${item.key}` : undefined,
          placeholder: item.placeholderKey ? t(item.placeholderKey) : undefined,
          ref: fieldRef,
          onChange: (event) => setValue(event.target.value),
        }),
        unit ? h('span', { style: { fontSize: 12, color: 'var(--acc-fg-weak)' } }, unit) : null,
      )
    }

    function renderRow(item) {
      const meta = metaOf(item)
      const parsed = parsedOf(item)
      const draft = draftOf(item)
      const rowError = rowErrors[item.key]
      const pending = pendingReset[item.key] === true
      const isDirtyRow = rowDirty(item)
      const draftDiffersDefault = parsed.ok ? !valuesEqual(parsed.value, meta.defaultValue) : true
      const canReset = pending || meta.hasOverride === true || !valuesEqual(meta.value, meta.defaultValue) || draftDiffersDefault
      const source = meta.source === 'state' ? 'state' : meta.source === 'config' ? 'config' : null
      const noticeNode = typeof item.renderNotice === 'function'
        ? item.renderNotice({ item, t, value: draft, onChange: (next) => setDraftValue(item, next) })
        : null
      return h(
        Fragment,
        { key: item.key },
        h(
          'div',
          { className: `acc-pref-row${isDirtyRow ? ' is-dirty' : ''}`, 'data-pref-key': item.key },
          h(
            'div',
            { className: 'acc-pref-label' },
            h('div', { style: { fontSize: 12, fontWeight: 500, color: 'var(--acc-fg)' } }, t(item.labelKey)),
            item.hintKey ? h('div', { style: { fontSize: 11, lineHeight: '15px', color: 'var(--acc-fg-weak)', marginTop: '2px' } }, t(item.hintKey)) : null,
            pending
              ? h('div', { style: { fontSize: 11, lineHeight: '15px', color: 'var(--acc-accent-text)', marginTop: '2px' } }, t('about.resetPending'))
              : null,
          ),
          h(
            'div',
            { className: 'acc-pref-controls' },
            source === 'state'
              ? h(C.Badge, { tone: 'info', title: t('about.sourceStateTitle') }, t('about.sourceState'))
              : source === 'config'
                ? h(C.Badge, { tone: 'neutral' }, t('about.sourceConfig'))
                : null,
            renderControl(item),
            pending
              ? h(C.Btn, { tone: 'ghost', disabled: saving, ariaLabel: `${t('about.cancelReset')}: ${t(item.labelKey)}`, onClick: () => cancelReset(item) }, t('about.cancelReset'))
              : canReset
                ? h(C.Btn, { tone: 'ghost', disabled: saving, ariaLabel: `${t('about.reset')}: ${t(item.labelKey)}`, onClick: () => requestReset(item) }, t('about.reset'))
                : null,
          ),
        ),
        rowError
          ? h('div', { id: `pref-err-${item.key}`, style: { fontSize: 12, lineHeight: '18px', color: 'var(--acc-danger-text)', padding: '0 0 8px' } }, rowError)
          : null,
        noticeNode
          ? h('div', { style: { padding: '0 0 8px', minWidth: 0 } }, noticeNode)
          : null,
      )
    }

    return h(
      Fragment,
      null,
      h(
        'section',
        { className: 'acc-card' },
        h(
          'div',
          { className: 'acc-card-head' },
          h(
            'div',
            { className: 'acc-card-heading' },
            h('h3', { className: 'acc-card-title' }, title),
            hint ? h('p', { className: 'acc-card-subtitle' }, hint) : null,
          ),
        ),
        h(
          'div',
          { className: 'acc-card-body' },
          notices || null,
          mainItems.map(renderRow),
          advancedItems.length > 0
            ? h(
                C.Disclosure,
                {
                  open: advancedOpen,
                  label: t(advancedLabelKey || 'about.advancedOptions'),
                  hint: overriddenAdvanced > 0 ? t('about.advancedOverridden', { count: overriddenAdvanced }) : undefined,
                  onToggle: () => setAdvancedUserOpen(!advancedOpen),
                },
                advancedHint
                  ? h('div', { style: { fontSize: 11, lineHeight: '16px', color: 'var(--acc-fg-weak)' } }, advancedHint)
                  : null,
                advancedItems.map(renderRow),
              )
            : null,
        ),
      ),
      error !== null
        ? h(C.Notice, { tone: 'danger' }, errorText(error, t('about.saveFailed')))
        : null,
      h(
        'div',
        { className: 'acc-pref-savebar' },
        h(
          'span',
          { style: { fontSize: 11, color: 'var(--acc-fg-weak)', marginRight: 'auto' } },
          savedFlag && !dirty ? t('about.saved') : dirty ? t('about.dirty') : '',
        ),
        h(C.Btn, { tone: 'ghost', disabled: saving || !dirty, onClick: discard }, t('about.discard')),
        h(C.Btn, { tone: 'primary', disabled: saving || !dirty, onClick: save }, saving ? t('common.loading') : t('about.save')),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Model & time-zone category                                                */
  /* ------------------------------------------------------------------------ */

  function ModelCategory(props) {
    const { t } = props
    return h(
      'div',
      { style: STACK },
      h('p', { style: { margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--acc-fg-weak)' } }, t('about.modelGroupHint')),
      ACC.settingsCards?.ModelsTemperatureCard ? h(ACC.settingsCards.ModelsTemperatureCard, { t }) : null,
      ACC.settingsCards?.ModelsTimezoneCard ? h(ACC.settingsCards.ModelsTimezoneCard, { t }) : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Usage category                                                            */
  /* ------------------------------------------------------------------------ */

  function UsageCategory(props) {
    const { t, fields, summary, onSavedView, onDirtyChange, onSummaryRefresh } = props
    const [liveSaving, setLiveSaving] = useState(false)
    const [liveError, setLiveError] = useState(null)
    const usageToday = isRecord(summary?.usageToday) ? summary.usageToday : null
    const available = usageToday !== null && usageToday.available !== false
    const enabled = available ? usageToday.enabled !== false : null

    async function toggleLive() {
      if (liveSaving || enabled === null) return
      setLiveSaving(true)
      setLiveError(null)
      try {
        await ACC.api('usage.setEnabled', { enabled: !enabled })
        if (typeof onSummaryRefresh === 'function') onSummaryRefresh()
      } catch (err) {
        setLiveError(err)
      } finally {
        setLiveSaving(false)
      }
    }

    const spec = [
      { key: 'usageRetentionDays', kind: 'int', min: 7, max: 730, unitKey: 'about.unitDays', labelKey: 'about.f.usageRetentionDays', hintKey: 'about.h.usageRetentionDays' },
      { key: 'usageMaxLogBytes', kind: 'mib-int', min: 1, max: 4096, unitKey: 'about.unitMiB', labelKey: 'about.f.usageMaxLogBytes', hintKey: 'about.h.usageMaxLogBytes' },
      { key: 'usageReplayDays', kind: 'int', min: 1, max: 365, unitKey: 'about.unitDays', labelKey: 'about.f.usageReplayDays', hintKey: 'about.h.usageReplayDays', advanced: true },
      { key: 'usageReplaySessions', kind: 'int', min: 1, max: 2000, unitKey: 'about.unitSessions', labelKey: 'about.f.usageReplaySessions', hintKey: 'about.h.usageReplaySessions', advanced: true },
      { key: 'usageRecordsSessions', kind: 'int', min: 1, max: 200, unitKey: 'about.unitSessions', labelKey: 'about.f.usageRecordsSessions', hintKey: 'about.h.usageRecordsSessions', advanced: true },
    ]

    return h(
      'div',
      { style: STACK },
      h(
        'section',
        { className: 'acc-card' },
        h(
          'div',
          { className: 'acc-card-head', style: { borderBottom: 'none' } },
          h(
            'div',
            { className: 'acc-card-heading' },
            h('h3', { className: 'acc-card-title' }, t('about.usageLiveTitle')),
            h('p', { className: 'acc-card-subtitle' }, t('about.usageLiveHint')),
          ),
          h(
            'div',
            { className: 'acc-card-actions' },
            h(C.Badge, { tone: 'info' }, t('about.usageLiveBadge')),
            enabled === null
              ? null
              : h(
                  'button',
                  {
                    type: 'button',
                    role: 'switch',
                    'aria-checked': enabled,
                    'aria-label': t('about.usageLiveTitle'),
                    className: `acc-btn${enabled ? ' acc-btn-primary' : ''}`,
                    disabled: liveSaving,
                    onClick: toggleLive,
                  },
                  enabled ? t('temp.on') : t('temp.off'),
                ),
          ),
        ),
        liveError !== null
          ? h('div', { style: { padding: '0 14px 12px' } }, h(C.Notice, { tone: 'danger' }, errorText(liveError, t('about.saveFailed'))))
          : null,
      ),
      h(PrefsForm, {
        categoryId: 'usage',
        t,
        fields,
        spec,
        title: t('about.usageGroup'),
        hint: t('about.usageGroupHint'),
        advancedLabelKey: 'about.usageAdvanced',
        onSavedView,
        onDirtyChange,
      }),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Pricing & peak category                                                   */
  /* ------------------------------------------------------------------------ */

  function PricingCategory(props) {
    const { t, fields, onSavedView, onDirtyChange } = props
    const [modalOpen, setModalOpen] = useState(false)
    const [priceNonce, setPriceNonce] = useState(0)
    const pricesSummary = ACC.useAsync((context) => ACC.api('usage.prices', {}, context), [priceNonce])
    const overrideCount = pricesSummary.data && Array.isArray(pricesSummary.data.overrides) ? pricesSummary.data.overrides.length : 0
    const closeModal = () => {
      setModalOpen(false)
      setPriceNonce((nonce) => nonce + 1)
    }

    const spec = [
      {
        key: 'usageBuiltinPrices',
        kind: 'bool',
        labelKey: 'about.f.usageBuiltinPrices',
        hintKey: 'about.h.usageBuiltinPrices',
        renderNotice: ({ item, t: tt, value, onChange }) => (value !== true
          ? h(
              C.Notice,
              { tone: 'warn' },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '6px', alignItems: 'flex-start' } },
                h('span', null, tt('about.warnBuiltinPrices')),
                h(C.Btn, { tone: 'ghost', onClick: () => onChange(true) }, tt('about.reenableBuiltin')),
              ),
            )
          : null),
      },
      {
        key: 'usageOffPeakRatio',
        kind: 'number',
        min: 0.1,
        max: 1,
        step: 0.05,
        unitFor: (value) => {
          const text = String(value ?? '').trim()
          const amount = Number(text)
          return text !== '' && Number.isFinite(amount) ? `${Math.round(amount * 100)}%` : ''
        },
        labelKey: 'about.f.usageOffPeakRatio',
        hintKey: 'about.h.usageOffPeakRatio',
      },
      { key: 'usageOutlierFactor', kind: 'int', min: 2, max: 20, labelKey: 'about.f.usageOutlierFactor', hintKey: 'about.h.usageOutlierFactor', advanced: true },
      { key: 'usagePeakHolidays', kind: 'date-list', labelKey: 'about.f.usagePeakHolidays', hintKey: 'about.h.usagePeakHolidays', advanced: true },
      { key: 'usagePeakWindows', kind: 'peak-windows', labelKey: 'about.peakWindowsLabel', hintKey: 'about.peakWindowsHint', advanced: true },
    ]

    return h(
      'div',
      { style: STACK },
      h(PrefsForm, {
        categoryId: 'pricing',
        t,
        fields,
        spec,
        title: t('about.pricingGroup'),
        hint: t('about.pricingGroupHint'),
        advancedLabelKey: 'about.pricingAdvanced',
        advancedHint: t('about.peakWindowsHistoricalNote'),
        onSavedView,
        onDirtyChange,
      }),
      h(
        'section',
        { className: 'acc-card' },
        h(
          'div',
          { className: 'acc-card-head', style: { borderBottom: 'none' } },
          h('div', { className: 'acc-card-heading' }, h('h3', { className: 'acc-card-title' }, t('about.overridesRowLabel'))),
          h(
            'div',
            { className: 'acc-card-actions' },
            h(C.Badge, { tone: overrideCount > 0 ? 'info' : 'neutral' }, ACC.fmt.num(overrideCount)),
            h(C.Btn, { tone: 'ghost', onClick: () => setModalOpen(true) }, t('about.overridesManage')),
          ),
        ),
      ),
      modalOpen
        ? h(
            C.Modal,
            {
              title: t('about.overridesModalTitle'),
              onClose: closeModal,
              footer: h(C.Btn, { onClick: closeModal }, t('common.close')),
            },
            h(ACC.usageSettings.PricingPanel, { t, onChanged: () => setPriceNonce((nonce) => nonce + 1) }),
          )
        : null,
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Quota category                                                            */
  /* ------------------------------------------------------------------------ */

  function QuotaCategory(props) {
    const { t, fields, onSavedView, onDirtyChange } = props
    const [catalogOpen, setCatalogOpen] = useState(false)
    const spec = [
      { key: 'quotaAutoDetect', kind: 'bool', labelKey: 'about.f.quotaAutoDetect', hintKey: 'about.h.quotaAutoDetect' },
      { key: 'quotaDetectLocalLogins', kind: 'bool', labelKey: 'about.f.quotaDetectLocalLogins', hintKey: 'about.h.quotaDetectLocalLogins' },
      { key: 'quotaCacheSeconds', kind: 'int', min: 0, max: 3600, unitKey: 'about.unitSeconds', labelKey: 'about.f.quotaCacheSeconds', hintKey: 'about.h.quotaCacheSeconds', advanced: true },
      { key: 'quotaProxy', kind: 'text', placeholderKey: 'about.quotaProxyPlaceholder', labelKey: 'about.f.quotaProxy', hintKey: 'about.h.quotaProxy', advanced: true },
      { key: 'quotaProviders', kind: 'json-array', placeholderKey: 'about.quotaProvidersPlaceholder', labelKey: 'about.f.quotaProviders', hintKey: 'about.h.quotaProviders', advanced: true },
    ]
    return h(
      'div',
      { style: STACK },
      h(PrefsForm, {
        categoryId: 'quota',
        t,
        fields,
        spec,
        title: t('about.quotaGroup'),
        hint: t('about.quotaGroupHint'),
        advancedLabelKey: 'about.quotaAdvanced',
        onSavedView,
        onDirtyChange,
      }),
      h(
        'div',
        { style: { border: '0.5px solid var(--acc-border)', borderRadius: 'var(--acc-radius)' } },
        h(
          'button',
          {
            type: 'button',
            className: 'acc-disclosure-head',
            'aria-expanded': catalogOpen,
            onClick: () => setCatalogOpen(!catalogOpen),
            style: { width: '100%', background: 'none', border: 0, textAlign: 'left' },
          },
          h('span', { 'aria-hidden': 'true', className: 'acc-muted', style: { marginRight: '6px' } }, catalogOpen ? '▾' : '▸'),
          h('span', { style: { fontSize: 12 } }, t('about.quotaCatalogLabel')),
        ),
        catalogOpen ? h('div', { style: { padding: '0 12px 10px' } }, h(ACC.usageSettings.QuotaCatalog, { t })) : null,
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* System / Advanced & backups                                               */
  /* ------------------------------------------------------------------------ */

  function SystemCategory(props) {
    const { t, fields, onSavedView, onDirtyChange } = props
    const spec = [
      { key: 'maxBackups', kind: 'int', min: 1, max: 200, unitKey: 'about.unitBackups', labelKey: 'about.f.maxBackups', hintKey: 'about.h.maxBackups' },
    ]
    return h(
      'div',
      { style: STACK },
      h(PrefsForm, {
        categoryId: 'system',
        t,
        fields,
        spec,
        title: t('about.systemGroup'),
        hint: t('about.systemGroupHint'),
        onSavedView,
        onDirtyChange,
      }),
      h(
        'section',
        { className: 'acc-card' },
        h(
          'div',
          { className: 'acc-card-head', style: { borderBottom: 'none' } },
          h('div', { className: 'acc-card-heading' }, h('h3', { className: 'acc-card-title' }, t('about.systemNotesTitle'))),
        ),
        h(
          'div',
          { style: { padding: '0 14px 12px', display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { fontSize: 12, lineHeight: '18px', color: 'var(--acc-fg-weak)' } }, t('about.systemNoteBackup')),
          h('div', { style: { fontSize: 12, lineHeight: '18px', color: 'var(--acc-fg-weak)' } }, t('about.systemNoteConfig')),
          h('div', { style: { fontSize: 12, lineHeight: '18px', color: 'var(--acc-fg-weak)' } }, t('about.systemNoteRetired')),
        ),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Environment & modules category                                            */
  /* ------------------------------------------------------------------------ */

  function EnvCategory(props) {
    const { summary, t } = props
    const env = isRecord(summary?.environment) ? summary.environment : {}
    const capabilities = isRecord(summary?.capabilities) ? summary.capabilities : null
    const modules = Array.isArray(summary?.modules) ? summary.modules : []
    const fullCount = modules.filter((m) => isRecord(m) && m.state === 'FULL').length
    const badModules = modules.filter((m) => !(isRecord(m) && m.state === 'FULL'))
    const badCount = badModules.length
    const allFull = modules.length > 0 && badCount === 0
    const [allModulesOpen, setAllModulesOpen] = useState(false)
    const [showAll, setShowAll] = useState(false)
    const rows = allFull ? modules : (showAll ? modules : badModules)
    const items = [
      { label: t('about.env.version'), value: String(summary?.pluginVersion || env.pluginVersion || '—') },
      { label: t('about.env.node'), value: env.node ? String(env.node) : '—' },
      { label: t('about.env.platform'), value: String(env.platform || '—') },
      { label: t('about.env.installDir'), value: env.installDir ? h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(env.installDir)) : '—' },
      { label: t('about.env.cwd'), value: env.cwd ? h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(env.cwd)) : '—' },
      { label: t('about.env.storageRoot'), value: env.storageRoot ? h('span', { className: 'acc-mono', style: { wordBreak: 'break-all' } }, String(env.storageRoot)) : '—' },
    ]
    const capsLine = capabilities !== null
      ? t('about.capabilitiesLine', { present: Number(capabilities.present ?? 0), total: Number(capabilities.total ?? 0) })
      : ''
    const table = h(C.Table, {
      columns: [
        { key: 'id', label: t('about.colModule'), render: (row) => h('span', { className: 'acc-mono', style: { fontSize: 12 } }, String(row.id || '—')) },
        {
          key: 'state',
          label: t('about.colState'),
          render: (row) => h(C.Badge, { tone: row.state === 'FULL' ? 'success' : row.state === 'PARTIAL' ? 'warn' : 'danger' }, t(row.state === 'FULL' ? 'about.stateFull' : row.state === 'PARTIAL' ? 'about.statePartial' : 'about.stateBlocked')),
        },
        { key: 'methods', label: t('about.colMethods'), align: 'right', render: (row) => ACC.fmt.num(Number(row.methodCount || 0)) },
        { key: 'detail', label: t('about.colDetail'), truncate: true, render: (row) => h('span', { className: 'acc-muted', style: { fontSize: 11 } }, String(row.detail || '—')) },
      ],
      rows,
      rowKey: 'id',
      empty: null,
    })

    return h(
      'div',
      { style: STACK },
      h(
        C.Card,
        { title: t('about.envTitle') },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
          h(C.KeyValues, { items }),
          capsLine ? h('div', { style: { fontSize: 11, lineHeight: '16px', color: 'var(--acc-fg-weak)' } }, capsLine) : null,
        ),
      ),
      h(
        C.Card,
        { title: t('about.modulesTitle'), subtitle: `${modules.length}` },
        allFull
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h('div', { style: { fontSize: 12, lineHeight: '18px', color: 'var(--acc-success-text)' } }, t('about.modulesAllOk', { count: modules.length })),
              h(
                C.Disclosure,
                { open: allModulesOpen, label: allModulesOpen ? t('about.modulesCollapse') : t('about.modulesExpand'), onToggle: () => setAllModulesOpen(!allModulesOpen) },
                table,
              ),
            )
          : h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              h('div', { style: { fontSize: 12, lineHeight: '18px', color: 'var(--acc-warn-text)' } }, t('about.modulesProblem', { bad: badCount })),
              table,
              h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'flex-end' } },
                h(C.Btn, { tone: 'ghost', onClick: () => setShowAll(!showAll) }, showAll ? t('about.modulesShowProblemsOnly') : t('about.modulesShowAll')),
              ),
            ),
      ),
    )
  }

  /* ------------------------------------------------------------------------ */
  /* Page shell                                                                */
  /* ------------------------------------------------------------------------ */

  function AboutPage(props) {
    const { t, navigate } = props
    const [category, setCategory] = useState('model')
    const [summaryNonce, setSummaryNonce] = useState(0)
    const summary = ACC.useAsync((context) => ACC.api('overview.summary', { lite: true }, context), [summaryNonce])
    const refreshSummary = useCallback(() => setSummaryNonce((nonce) => nonce + 1), [])
    const [prefsView, setPrefsView] = useState(null)
    const [prefsStatus, setPrefsStatus] = useState('loading')
    const [prefsError, setPrefsError] = useState(null)
    const [prefsNonce, setPrefsNonce] = useState(0)
    const [pendingSwitch, setPendingSwitch] = useState(null)
    const dirtyRef = useRef(new Set())

    useEffect(() => {
      let alive = true
      const controller = new AbortController()
      setPrefsStatus('loading')
      ACC.api('prefs.get', {}, { signal: controller.signal }).then((view) => {
        if (!alive) return
        setPrefsView(view)
        setPrefsStatus('ready')
        setPrefsError(null)
      }).catch((error) => {
        if (!alive || (error && error.name === 'AbortError')) return
        setPrefsStatus('error')
        setPrefsError(error)
      })
      return () => {
        alive = false
        controller.abort()
      }
    }, [prefsNonce])

    const onDirtyChange = useCallback((categoryId, dirty) => {
      if (dirty) dirtyRef.current.add(categoryId)
      else dirtyRef.current.delete(categoryId)
    }, [])

    function selectCategory(nextId) {
      if (nextId === category) return
      if (dirtyRef.current.has(category)) {
        setPendingSwitch(nextId)
        return
      }
      setCategory(nextId)
    }

    function confirmSwitch() {
      if (pendingSwitch === null) return
      dirtyRef.current.delete(category)
      setPendingSwitch(null)
      setCategory(pendingSwitch)
    }

    let body = null
    if (category === 'model') {
      body = h(ModelCategory, { t })
    } else if (category === 'tools') {
      const Tools = ACC.toolsPanel?.ToolsPanel
      body = Tools ? h(Tools, { t }) : null
    } else if (category === 'env') {
      body = summary.data
        ? h(EnvCategory, { summary: summary.data, t })
        : summary.status === 'error'
          ? h(C.ErrorBox, { error: summary.error, onRetry: refreshSummary, label: t('about.loadFailed') })
          : h(C.Loading, { label: t('about.loading') })
    } else if (!prefsView) {
      body = prefsStatus === 'error'
        ? h(C.ErrorBox, { error: prefsError, onRetry: () => setPrefsNonce((nonce) => nonce + 1), label: t('about.prefsFailed') })
        : h(C.Loading, { label: t('about.prefsLoading') })
    } else {
      const fields = isRecord(prefsView.fields) ? prefsView.fields : {}
      const shared = { t, fields, onSavedView: setPrefsView, onDirtyChange }
      if (category === 'usage') {
        body = h(UsageCategory, { ...shared, summary: summary.data, onSummaryRefresh: refreshSummary })
      } else if (category === 'pricing') {
        body = h(PricingCategory, shared)
      } else if (category === 'quota') {
        body = h(QuotaCategory, shared)
      } else {
        body = h(SystemCategory, shared)
      }
    }

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px', paddingTop: '4px', minWidth: 0 } },
      summary.data
        ? h(AboutHero, { summary: summary.data, t, navigate, onRefresh: refreshSummary, refreshing: summary.status === 'loading' })
        : summary.status === 'error'
          ? h(C.ErrorBox, { error: summary.error, onRetry: refreshSummary, label: t('about.loadFailed') })
          : null,
      h(
        'div',
        { className: 'acc-tabs acc-subtabs', role: 'group', 'aria-label': t('about.catAria') },
        CATEGORIES.map((item) => h(
          'button',
          {
            key: item.id,
            type: 'button',
            className: `acc-tab${category === item.id ? ' is-active' : ''}`,
            'aria-pressed': category === item.id,
            onClick: () => selectCategory(item.id),
          },
          t(item.labelKey),
        )),
      ),
      h('div', { className: 'acc-about-pane' }, body),
      pendingSwitch !== null
        ? h(
            C.Modal,
            {
              title: t('about.unsavedSwitchTitle'),
              onClose: () => setPendingSwitch(null),
              footer: h(
                'div',
                { className: 'acc-row', style: { justifyContent: 'flex-end', gap: '8px' } },
                h(C.Btn, { tone: 'ghost', onClick: () => setPendingSwitch(null) }, t('about.keepEditing')),
                h(C.Btn, { tone: 'danger', onClick: confirmSwitch }, t('about.discardAndSwitch')),
              ),
            },
            h('p', { style: { margin: 0, fontSize: 13, lineHeight: '20px' } }, t('about.unsavedSwitch')),
          )
        : null,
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
