/* ---------------------------------------------------------------------------
 * ACC app — the settings-section shell: one first-level entry ("Agent 控制台")
 * with an internal secondary navigation rendered from registered pages.
 * Concatenated last by scripts/build-client.mjs; must end with `apply`.
 * ------------------------------------------------------------------------- */

ACC.CSS = `
/* Every colour, radius and font comes from the host theme; the fallbacks are the
 * host's light values so a missing variable still renders sanely. No dark-mode
 * branch is needed: the host overrides the same --dsw-alias-* names on <body>. */
.acc-root {
  --acc-fg: var(--dsw-alias-label-primary, #0f1115);
  --acc-fg-weak: var(--dsw-alias-label-secondary, #61666b);
  --acc-fg-faint: var(--dsw-alias-label-tertiary, #81858c);
  --acc-card: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1, #fff));
  --acc-card-stroke: var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2, rgba(0, 0, 0, .1)));
  --acc-hover: var(--dsw-alias-interactive-bg-hover, rgba(38, 49, 72, .06));
  --acc-border: var(--dsw-alias-border-l2, rgba(0, 0, 0, .1));
  --acc-accent: var(--dsw-alias-state-business-primary, #4176e6);
  --acc-danger: var(--dsw-alias-state-error-primary, #ec1313);
  --acc-warn: var(--dsw-alias-state-warn-primary, #f59e0b);
  --acc-success: var(--dsw-alias-state-success-primary, #22c55e);
  --acc-mask: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, .35));
  --acc-radius: var(--dsw-radius-md, 12px);
  --acc-radius-sm: var(--dsw-radius-sm, 8px);
  --acc-mono: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  --acc-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
  color: var(--acc-fg);
  font: var(--dsw-font-xs-13, 13px/22px var(--acc-font));
  display: flex;
  flex-direction: column;
  gap: 16px;
  /* The host settings panel already scrolls and pads its content column;
   * only vertical rhythm belongs here (no height/overflow takeover). */
  padding: 8px 0;
}
.acc-root * { box-sizing: border-box; }
.acc-root :focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--acc-accent)); outline-offset: 1px; }
.acc-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.acc-title { margin: 0; font: var(--dsw-font-base-strong-16, 600 16px/24px var(--acc-font)); }
.acc-subtitle { margin: 2px 0 0; color: var(--acc-fg-weak); font: var(--dsw-font-xs-13, 13px/20px var(--acc-font)); }
.acc-header-meta { display: flex; align-items: center; gap: 8px; color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-body { display: grid; grid-template-columns: 188px minmax(0, 1fr); gap: 16px; align-items: start; }
.acc-body-narrow { display: flex; flex-direction: column; gap: 12px; }
.acc-select { padding: 6px 8px; border: 1px solid var(--acc-border); border-radius: var(--acc-radius-sm); background: var(--acc-card); color: var(--acc-fg); font: inherit; }
.acc-nav { display: flex; flex-direction: column; gap: 2px; position: sticky; top: 0; align-self: start; max-height: calc(100vh - 180px); overflow: auto; padding-right: 4px; }
.acc-nav-item { display: flex; align-items: center; justify-content: space-between; gap: 6px; width: 100%; padding: 6px 8px; border: 0; border-radius: var(--acc-radius-sm); background: transparent; color: var(--acc-fg); font: inherit; text-align: left; cursor: pointer; }
.acc-nav-item:hover { background: var(--acc-hover); }
.acc-nav-item.is-active { background: var(--acc-hover); color: var(--acc-accent); font-weight: 600; }
.acc-nav-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acc-nav-state { flex: none; font: var(--dsw-font-xxs-12, 12px/16px var(--acc-font)); opacity: .8; }
.acc-content { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.acc-content-inner { display: flex; flex-direction: column; gap: 16px; }
.acc-card { border: .5px solid var(--acc-card-stroke); border-radius: var(--acc-radius); background: var(--acc-card); }
.acc-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 12px 16px; border-bottom: .5px solid var(--acc-card-stroke); }
.acc-card-title { margin: 0; font: var(--dsw-font-xs-strong-13, 600 13px/20px var(--acc-font)); }
.acc-card-subtitle { margin: 2px 0 0; color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-card-actions { display: flex; gap: 8px; flex: none; }
.acc-card-body { padding: 16px; display: flex; flex-direction: column; gap: 12px; }
.acc-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.acc-btn { display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px; border: 1px solid var(--acc-border); border-radius: var(--acc-radius-sm); background: var(--acc-card); color: var(--acc-fg); font: var(--dsw-font-xxs-12, 12px/20px var(--acc-font)); cursor: pointer; }
.acc-btn:hover:not(:disabled) { background: var(--acc-hover); }
.acc-btn:disabled { opacity: .5; cursor: not-allowed; }
.acc-btn-primary { background: var(--acc-accent); border-color: var(--acc-accent); color: #fff; }
.acc-btn-primary:hover:not(:disabled) { filter: brightness(1.06); }
.acc-btn-danger { border-color: var(--acc-danger); color: var(--acc-danger); }
.acc-btn-ghost { border-color: transparent; background: transparent; color: var(--acc-fg-weak); }
.acc-badge { display: inline-flex; align-items: center; padding: 0 8px; border: .5px solid var(--acc-border); border-radius: 999px; font: var(--dsw-font-xxs-12, 12px/20px var(--acc-font)); white-space: nowrap; }
.acc-badge-neutral { color: var(--acc-fg-weak); }
.acc-badge-success { color: var(--acc-success); border-color: var(--acc-success); }
.acc-badge-warn { color: var(--acc-warn); border-color: var(--acc-warn); }
.acc-badge-danger { color: var(--acc-danger); border-color: var(--acc-danger); }
.acc-badge-info { color: var(--acc-accent); border-color: var(--acc-accent); }
.acc-state { display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 32px 16px; text-align: center; border: 1px dashed var(--acc-border); border-radius: var(--acc-radius); }
.acc-state-loading { flex-direction: row; justify-content: center; border-style: solid; padding: 16px; color: var(--acc-fg-weak); }
.acc-state-title { font-weight: 600; }
.acc-state-hint, .acc-state-message { color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); max-width: 560px; }
.acc-state-code { font-family: var(--acc-mono); font-size: 11px; color: var(--acc-danger); }
.acc-state-error { border-color: var(--acc-danger); border-style: solid; }
.acc-state-action { margin-top: 4px; }
.acc-spinner { width: 12px; height: 12px; border: 2px solid var(--acc-border); border-top-color: var(--acc-accent); border-radius: 50%; animation: acc-spin .8s linear infinite; }
@keyframes acc-spin { to { transform: rotate(360deg); } }
.acc-notice { padding: 8px 12px; border-radius: var(--acc-radius-sm); border: .5px solid var(--acc-border); background: var(--acc-hover); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-notice-info { border-color: var(--acc-accent); }
.acc-notice-warn { border-color: var(--acc-warn); color: var(--acc-warn); }
.acc-notice-danger { border-color: var(--acc-danger); color: var(--acc-danger); }
.acc-notice-success { border-color: var(--acc-success); color: var(--acc-success); }
.acc-table-wrap { overflow: auto; border: .5px solid var(--acc-card-stroke); border-radius: var(--acc-radius-sm); }
.acc-table { width: 100%; border-collapse: collapse; font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-table th, .acc-table td { padding: 6px 8px; border-bottom: .5px solid var(--acc-card-stroke); text-align: left; vertical-align: top; }
.acc-table th { position: sticky; top: 0; background: var(--acc-card); color: var(--acc-fg-weak); font-weight: 600; white-space: nowrap; }
.acc-table tr:last-child td { border-bottom: 0; }
.acc-align-right { text-align: right; }
.acc-align-center { text-align: center; }
.acc-kv { display: grid; grid-template-columns: minmax(96px, 168px) minmax(0, 1fr); gap: 4px 16px; margin: 0; font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-kv-row { display: contents; }
.acc-kv-key { color: var(--acc-fg-weak); }
.acc-kv-value { margin: 0; word-break: break-word; }
.acc-code { margin: 0; padding: 8px 12px; border: .5px solid var(--acc-card-stroke); border-radius: var(--acc-radius-sm); background: var(--acc-hover); font-family: var(--acc-mono); font-size: 11px; line-height: 1.45; max-height: 320px; overflow: auto; white-space: pre-wrap; word-break: break-word; }
.acc-modal-backdrop { position: fixed; inset: 0; z-index: 60; display: flex; align-items: center; justify-content: center; background: var(--acc-mask); }
.acc-modal { width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 64px); display: flex; flex-direction: column; border: 1px solid var(--acc-border); border-radius: var(--acc-radius); background: var(--acc-card); color: var(--acc-fg); box-shadow: var(--dsw-elevation-prominent, 0 12px 32px rgba(0, 0, 0, .28)); }
.acc-modal-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 16px; border-bottom: .5px solid var(--acc-card-stroke); }
.acc-modal-title { margin: 0; font: var(--dsw-font-xs-strong-13, 600 13px/20px var(--acc-font)); }
.acc-modal-body { padding: 16px; overflow: auto; display: flex; flex-direction: column; gap: 12px; }
.acc-stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.acc-stat { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 12px 16px; text-align: left; font: inherit; color: inherit; cursor: pointer; }
.acc-stat:hover { border-color: var(--acc-accent); }
.acc-stat-label { color: var(--acc-fg-weak); font: var(--dsw-font-xxs-12, 12px/18px var(--acc-font)); }
.acc-stat-value { font: var(--dsw-font-base-strong-16, 600 16px/24px var(--acc-font)); }
.acc-stat-reason { color: var(--acc-danger); font: var(--dsw-font-xxs-12, 12px/16px var(--acc-font)); overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.acc-stat-unavailable .acc-stat-value { color: var(--acc-fg-weak); font-size: 13px; }
.acc-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.acc-muted { color: var(--acc-fg-weak); }
.acc-mono { font-family: var(--acc-mono); font-size: 11px; }
.acc-grow { flex: 1 1 auto; min-width: 0; }
.acc-hidden { display: none; }
@media (prefers-reduced-motion: reduce) {
  .acc-root *, .acc-root *::before, .acc-root *::after { animation: none !important; transition: none !important; }
}
`

const ACC_PAGE_STORAGE_KEY = 'dsh-acc:page'

/** @param {string} state @returns {string} badge tone for a module state */
function stateTone(state) {
  if (state === 'FULL') return 'success'
  if (state === 'PARTIAL' || state === 'ALTERNATIVE') return 'warn'
  if (state === 'BLOCKED') return 'danger'
  return 'neutral'
}

/**
 * The one settings page. Owns internal navigation only; each page owns its
 * data, loading/error/empty states and destructive confirmations.
 * @param {{ t: (key: string, values?: Record<string, string | number>) => string }} props
 */
function AccSection(props) {
  const t = props.t
  const pages = ACC.pagesSorted()
  const [activeId, setActiveId] = useState(() => {
    try {
      const stored = localStorage.getItem(ACC_PAGE_STORAGE_KEY)
      if (stored !== null && pages.some((page) => page.id === stored)) return stored
    } catch {
      // private mode / storage disabled
    }
    return pages.length > 0 ? pages[0].id : ''
  })
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.innerWidth < 720)

  useEffect(() => {
    const onResize = () => setNarrow(window.innerWidth < 720)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    if (pages.length === 0) return
    if (!pages.some((page) => page.id === activeId)) {
      setActiveId(pages[0].id)
      return
    }
    try {
      localStorage.setItem(ACC_PAGE_STORAGE_KEY, activeId)
    } catch {
      // ignore storage failures
    }
  }, [activeId, pages])

  const health = ACC.useAsync((context) => ACC.health(context), [])
  const moduleStates = useMemo(() => {
    const out = {}
    const modules = health.status === 'ready' && health.data && Array.isArray(health.data.modules) ? health.data.modules : []
    for (const entry of modules) out[entry.id] = entry
    return out
  }, [health.status, health.data])

  const active = pages.find((page) => page.id === activeId) || pages[0]

  return h(
    'div',
    { className: 'acc-root' },
    h(
      'header',
      { className: 'acc-header' },
      h('div', null, h('h2', { className: 'acc-title' }, t('nav.title')), h('p', { className: 'acc-subtitle' }, t('nav.description'))),
      h(
        'div',
        { className: 'acc-header-meta' },
        health.status === 'error' ? h(C.Badge, { tone: 'danger', title: String(health.error && health.error.message) }, t('common.hostUnavailable')) : null,
        health.status === 'ready' && health.data ? h('span', { title: String(health.data.storageRoot || '') }, `v${health.data.version}`) : null,
        h(C.Btn, { tone: 'ghost', onClick: health.reload, title: t('common.refresh') }, t('common.refresh')),
      ),
    ),
    pages.length === 0
      ? h(C.Empty, { title: t('nav.empty'), hint: t('nav.emptyHint') })
      : h(
          'div',
          { className: narrow ? 'acc-body acc-body-narrow' : 'acc-body' },
          narrow
            ? h(
                'select',
                {
                  className: 'acc-select',
                  value: active ? active.id : '',
                  'aria-label': t('nav.ariaLabel'),
                  onChange: (event) => setActiveId(event.target.value),
                },
                pages.map((page) => h('option', { key: page.id, value: page.id }, t(page.titleKey))),
              )
            : h(
                'nav',
                { className: 'acc-nav', 'aria-label': t('nav.ariaLabel') },
                pages.map((page) =>
                  h(
                    'button',
                    {
                      key: page.id,
                      type: 'button',
                      className: `acc-nav-item${page.id === activeId ? ' is-active' : ''}`,
                      'aria-current': page.id === activeId ? 'page' : undefined,
                      onClick: () => setActiveId(page.id),
                    },
                    h('span', { className: 'acc-nav-label' }, t(page.titleKey)),
                    moduleStates[page.id] && moduleStates[page.id].state !== 'FULL'
                      ? h(
                          'span',
                          {
                            className: `acc-nav-state acc-badge acc-badge-${stateTone(moduleStates[page.id].state)}`,
                            title: String(moduleStates[page.id].detail || moduleStates[page.id].state),
                          },
                          moduleStates[page.id].state,
                        )
                      : null,
                  ),
                ),
              ),
          h(
            'div',
            { className: 'acc-content' },
            h(
              'div',
              { className: 'acc-content-inner' },
              active
                ? active.render({
                    t,
                    navigate: (id) => {
                      if (pages.some((page) => page.id === id)) setActiveId(id)
                    },
                  })
                : null,
            ),
          ),
        ),
  )
}

/**
 * Register the settings section, dictionaries, styles and the slot entry.
 * @param {{ locale: any, effect: Function, slots: any }} ctx
 */
function apply(ctx) {
  const t = ctx.locale.bind(ACC.NS)
  ctx.effect(() => ctx.locale.register(ACC.NS, { zh: ACC.i18n.zh, en: ACC.i18n.en }), 'acc: dictionaries')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.setAttribute('data-plugin', 'dsh-agent-control-center')
    style.textContent = ACC.CSS
    document.head.appendChild(style)
    return () => style.remove()
  }, 'acc: styles')
  ctx.slots.inject('settings.section', () =>
    ctx.slots.register(
      {
        name: 'settings.section',
        id: 'agent-control-center',
        order: 200,
        label: () => t('nav.title'),
        locale: ACC.NS,
      },
      (slotProps) => h(AccSection, { ...slotProps, t }),
    ),
  )
}

return { inject: ['slots', 'locale'], apply }
