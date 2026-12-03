/**
 * Recovery — one switch for "continue the interrupted turn after a restart".
 *
 * The engine behind it already exists: three continuation strategies, an
 * attempt/cooldown/stale/timeout budget, a resumable-candidate scan, and an
 * audit trail. None of that is a user-facing decision, so the page shows the
 * one thing the user does decide — on or off — and the last pass's counts.
 *
 * Registered as the `recovery` page.
 * @module dsh-agent-control-center/pages/recovery
 */
;(function () {
  // `ACC`, `h` and `C` come from the generated bundle preamble and the kernel;
  // every page shares that one closure.
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '8px' }
  const MUTED_STYLE = { color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '12px' }

  /**
   * A labelled switch. `aria-checked` carries the state, and a state word makes
   * it readable without relying on colour.
   * @param {{ on: boolean, disabled: boolean, busy: boolean, onToggle: Function, t: Function }} props
   */
  function Switch(props) {
    const t = props.t
    const label = props.busy ? t('recovery.switchBusy') : props.on ? t('recovery.switchOn') : t('recovery.switchOff')
    return h(
      'button',
      {
        type: 'button',
        role: 'switch',
        'aria-checked': props.on,
        'aria-label': `${t('recovery.switchLabel')}: ${label}`,
        className: `acc-btn acc-switch${props.on ? ' acc-btn-primary' : ''}`,
        disabled: props.disabled || props.busy,
        onClick: props.onToggle,
      },
      label,
    )
  }

  /** Last pass one-liner; nothing is shown before the first pass has run. */
  function lastPassText(lastPass, t) {
    if (lastPass === null || typeof lastPass !== 'object') return null
    const counts = lastPass.counts !== null && typeof lastPass.counts === 'object' ? lastPass.counts : {}
    const at = typeof lastPass.at === 'string' ? ACC.fmt.dateTime(lastPass.at) : ''
    return t('recovery.lastPass', {
      at,
      continued: ACC.fmt.num(counts.continued ?? 0),
      skipped: ACC.fmt.num(counts.skipped ?? 0),
    })
  }

  /** @param {{ t: Function }} props */
  function RecoveryPage(props) {
    const t = props.t
    const [nonce, setNonce] = ACC.useState(0)
    const [busy, setBusy] = ACC.useState(false)
    const [error, setError] = ACC.useState(null)
    const state = ACC.useAsync((context) => ACC.api('recovery.autoContinue.get', {}, context), [nonce])
    const reload = () => setNonce((value) => value + 1)

    if (state.status === 'loading') {
      return h('div', { style: PAGE_STYLE }, h(C.Card, { title: t('recovery.pageTitle') }, h(C.Loading, { label: t('common.loading') })))
    }
    if (state.status === 'error') {
      return h('div', { style: PAGE_STYLE }, h(C.Card, { title: t('recovery.pageTitle') }, h(C.ErrorBox, { error: state.error, onRetry: reload, label: t('recovery.failed') })))
    }
    const data = state.data !== null && typeof state.data === 'object' && !Array.isArray(state.data) ? state.data : {}
    if (data.available === false) {
      return h(
        'div',
        { style: PAGE_STYLE },
        h(C.Card, {
          title: t('recovery.pageTitle'),
          actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: reload, title: t('common.refresh'), ariaLabel: t('common.refresh') }, t('common.refresh')),
        }, h(C.Empty, { title: String(data.reason || t('recovery.resumeUnavailable')), hint: String(data.hint || ''), icon: 'info' })),
      )
    }

    const mode = String(data.mode || 'off')
    const enabled = data.enabled === true
    const continuation = data.continuation !== null && typeof data.continuation === 'object' ? data.continuation : {}
    const apiMissing = continuation.available === false
    const deploymentOff = data.configEnabled !== true
    const on = enabled && mode !== 'off'
    const describe = deploymentOff
      ? t('recovery.deploymentOff')
      : apiMissing
        ? t('recovery.apiMissing')
        : mode === 'notify'
          ? t('recovery.notifyOnly')
          : t('recovery.describe')

    const toggle = () => {
      if (deploymentOff || apiMissing) return
      setBusy(true)
      setError(null)
      // Binary switch: off stops everything, on continues them. A deployment
      // that wants the "notice only" middle stop sets it in its own config.
      const next = on ? 'off' : 'auto'
      ACC.api('recovery.autoContinue.set', { enabled: next !== 'off', mode: next })
        .then(() => reload())
        .catch((reason) => setError(reason))
        .finally(() => setBusy(false))
    }

    const last = lastPassText(data.lastPass ?? null, t)
    return h(
      'div',
      { style: PAGE_STYLE },
      h(C.Card, null,
        h(
          'div',
          { className: 'acc-row', style: { justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' } },
          h(
            'div',
            { style: { ...STACK_STYLE, minWidth: 0 } },
            h('strong', { style: { fontSize: '13px' } }, t('recovery.pageTitle')),
            h('span', { style: MUTED_STYLE }, describe),
            last === null ? null : h('span', { style: { ...MUTED_STYLE, color: 'var(--dsw-alias-label-tertiary, inherit)' } }, last),
          ),
          h(Switch, { on, disabled: deploymentOff || apiMissing, busy, onToggle: toggle, t }),
        ),
      ),
      error ? h(C.ErrorBox, { error, label: t('recovery.setFailed') }) : null,
    )
  }

  ACC.registerPage({
    id: 'recovery',
    titleKey: 'nav.recovery',
    order: 90,
    group: 'maintain',
    render: (props) => h(RecoveryPage, props),
  })
})()
