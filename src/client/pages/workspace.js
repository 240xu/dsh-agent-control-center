/**
 * Workspace package page — turn a workspace into one ZIP.
 *
 * The host already exports the current session's log (`/export`), so this page
 * answers the other question: "give me the files". It scans first and shows
 * exactly what would be packed, then builds once and offers one download.
 */
;(() => {
  /* Host theme tokens only: the aliases carry the host's dark theme, so this page
   * declares no palette of its own. */
  const TOKENS = {
    text: 'var(--dsw-alias-label-primary, #0f1115)',
    weak: 'var(--dsw-alias-label-secondary, #61666b)',
    faint: 'var(--acc-fg-faint, var(--dsw-alias-label-tertiary, #81858c))',
  }

  /** @param {string} value @returns {string} */
  function bytes(value) {
    return ACC.fmt.bytes(typeof value === 'number' ? value : 0)
  }

  /**
 * Turn an `available: false` payload into the Error shape `C.ErrorBox` renders,
 * so a refused read carries the host's reason and hint instead of a blank card.
 * @param {Function} t @param {any} payload
 * @returns {Error}
 */
function infoFailure(t, payload) {
  const error = new Error(String(payload?.reason ?? t('workspace.unavailable')))
  error.code = 'WORKSPACE_UNAVAILABLE'
  if (typeof payload?.hint === 'string' && payload.hint.length > 0) error.hint = payload.hint
  return error
}

/** @param {{ t: Function }} props */
  function WorkspacePage(props) {
    const t = props.t
    const [root, setRoot] = useState('')
    const [ignore, setIgnore] = useState('')
    const [scan, setScan] = useState(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState(null)
    const [job, setJob] = useState(null)
    const info = ACC.useAsync((context) => ACC.api('workspace.pack.info', {}, context), [])

    // Adopt the most recently used workspace root once, and keep the user's choice.
    ACC.useEffect(() => {
      if (info.status !== 'ready' || info.data === null || info.data === undefined) return
      const roots = Array.isArray(info.data.roots) ? info.data.roots : []
      setRoot((current) => (current === '' ? String(roots[0]?.path ?? '') : current))
      setIgnore((current) => (current === '' ? (Array.isArray(info.data.ignore) ? info.data.ignore.join(' ') : '') : current))
    }, [info.status, info.data])

    const patterns = () => ignore.split(/[\s,]+/u).map((value) => value.trim()).filter((value) => value.length > 0)

    const runScan = ACC.useCallback(() => {
      if (root === '') return
      setBusy(true)
      setError(null)
      setScan(null)
      ACC.api('workspace.pack.scan', { root, ignore: patterns() })
        .then((answer) => setScan(answer))
        .catch((reason) => setError(reason))
        .finally(() => setBusy(false))
    }, [root, ignore])

    const start = ACC.useCallback(() => {
      if (root === '') return
      setBusy(true)
      setError(null)
      ACC.api('workspace.pack.setIgnore', { ignore: patterns() }).catch(() => undefined)
      ACC.api('workspace.pack.start', { root, ignore: patterns() })
        .then((answer) => setJob(answer))
        .catch((reason) => setError(reason))
        .finally(() => setBusy(false))
    }, [root, ignore])

    const cancel = () => {
      ACC.api('workspace.pack.cancel', {}).catch(() => undefined)
    }

    // Poll only while a build runs; the archive is read once and then stays put.
    ACC.useEffect(() => {
      if (job === null || job.state === 'ready' || job.state === 'failed' || job.state === 'cancelled') return undefined
      const timer = setInterval(() => {
        ACC.api('workspace.pack.status', {})
          .then((answer) => {
            if (answer !== null && typeof answer === 'object' && answer.job !== null) setJob(answer.job)
          })
          .catch(() => undefined)
      }, 700)
      return () => clearInterval(timer)
    }, [job && job.state])

    const roots = info.status === 'ready' && info.data && Array.isArray(info.data.roots) ? info.data.roots : []
    const running = job !== null && (job.state === 'scanning' || job.state === 'running')
    const ready = job !== null && job.state === 'ready'

    // The form depends on `workspace.pack.info`; rendering it before the answer
    // arrives showed an empty root list, which reads as "there are no workspaces".
    if (info.status === 'loading' && info.data === undefined) {
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } }, h(C.Loading, { label: t('common.loading') }))
    }
    // A failed read is an error, not an empty result: separate the two so the
    // page never claims "no roots" when it actually could not look.
    const infoFailed = info.status === 'error' || (info.data !== null && info.data !== undefined && info.data.available === false)

    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
      infoFailed
        ? h(C.ErrorBox, {
            error: info.error ?? infoFailure(t, info.data),
            label: t('workspace.pickTitle'),
            onRetry: info.reload,
          })
        : null,
      h(
        C.Card,
        { title: t('workspace.pickTitle'), subtitle: t('workspace.pickSubtitle') },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
          h(
            'div',
            { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
            h('label', { className: 'acc-muted', htmlFor: 'acc-ws-root', style: { flex: '0 0 auto', minWidth: '86px' } }, t('workspace.rootLabel')),
            roots.length > 0
              ? h(
                  'select',
                  {
                    id: 'acc-ws-root',
                    className: 'acc-select',
                    value: root,
                    onChange: (event) => setRoot(event.target.value),
                    style: { flex: '1 1 260px', minWidth: 0 },
                  },
                  roots.map((entry) => h('option', { key: entry.path, value: entry.path }, `${entry.path} · ${t('workspace.rootSessions', { count: String(entry.sessions) })}`)),
                )
              : h('input', {
                  id: 'acc-ws-root',
                  type: 'text',
                  className: 'acc-input acc-mono',
                  value: root,
                  placeholder: '/path/to/workspace',
                  onChange: (event) => setRoot(event.target.value),
                  spellCheck: 'false',
                  style: { flex: '1 1 260px', minWidth: 0 },
                }),
          ),
          roots.length === 0
            ? h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, t('workspace.noRoots'))
            : null,
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: '3px' } },
            h('label', { className: 'acc-muted', htmlFor: 'acc-ws-ignore' }, t('workspace.ignoreLabel')),
            h('input', {
              id: 'acc-ws-ignore',
              type: 'text',
              className: 'acc-input acc-mono',
              value: ignore,
              onChange: (event) => setIgnore(event.target.value),
              spellCheck: 'false',
            }),
            h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, t('workspace.ignoreHint')),
          ),
          h(
            'div',
            { className: 'acc-row', style: { gap: '8px', flexWrap: 'wrap' } },
            h(C.Btn, { tone: 'primary', disabled: busy || root === '' || running, onClick: runScan }, busy && !running ? t('workspace.scanning') : t('workspace.scanAction')),
            h(C.Btn, { disabled: busy || root === '' || running, onClick: start }, t('workspace.packAction')),
            running ? h(C.Btn, { tone: 'ghost', onClick: cancel }, t('workspace.cancel')) : null,
          ),
          error !== null ? h(C.ErrorBox, { error, label: t('workspace.failed') }) : null,
        ),
      ),
      scan !== null
        ? h(
            C.Card,
            { title: t('workspace.scanTitle'), subtitle: t('workspace.scanSubtitle') },
            h(
              'div',
              { className: 'acc-stat-grid' },
              h(Stat, { label: t('workspace.statFiles'), value: ACC.fmt.num(scan.files) }),
              h(Stat, { label: t('workspace.statBytes'), value: bytes(scan.bytes) }),
              h(Stat, { label: t('workspace.statSkipped'), value: ACC.fmt.num(skippedTotal(scan.skipped)) }),
            ),
            scan.truncated
              ? h(C.Notice, { tone: 'warn' }, t('workspace.truncated', { files: ACC.fmt.num(scan.limits?.files), bytes: bytes(scan.limits?.bytes) }))
              : null,
            h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, skippedDetail(scan.skipped, t)),
          )
        : null,
      job !== null
        ? h(
            C.Card,
            { title: t('workspace.jobTitle'), subtitle: stateText(job, t) },
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
              running
                ? h('div', { style: { fontSize: '12px', color: TOKENS.weak } }, t('workspace.jobProgress', { done: ACC.fmt.num(job.done ?? 0), total: ACC.fmt.num(job.total ?? 0) }))
                : null,
              ready
                ? h(
                    'div',
                    { className: 'acc-row', style: { gap: '10px', flexWrap: 'wrap', alignItems: 'center' } },
                    h(
                      'a',
                      {
                        className: 'acc-btn',
                        href: `${ACC.packPath}?token=${encodeURIComponent(String(job.token))}`,
                        download: true,
                        style: { textDecoration: 'none' },
                      },
                      t('workspace.download', { size: bytes(job.archiveBytes) }),
                    ),
                    h('span', { style: { fontSize: '11px', color: TOKENS.faint } }, t('workspace.downloadHint', { files: ACC.fmt.num(job.files ?? 0) })),
                    h(C.Btn, { tone: 'ghost', onClick: () => setJob(null) }, t('workspace.dismiss')),
                  )
                : null,
              job.state === 'failed' && typeof job.error === 'string' ? h(C.Notice, { tone: 'danger' }, job.error) : null,
            ),
          )
        : null,
    )
  }

  /** @param {{ label: string, value: string }} props */
  function Stat(props) {
    return h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 } },
      h('span', { className: 'acc-stat-label' }, props.label),
      h('span', { className: 'acc-stat-value' }, props.value),
    )
  }

  /** @param {Record<string, number> | undefined} skipped */
  function skippedTotal(skipped) {
    if (skipped === null || typeof skipped !== 'object') return 0
    return Object.values(skipped).reduce((sum, value) => sum + (typeof value === 'number' ? value : 0), 0)
  }

  /** @param {Record<string, number> | undefined} skipped @param {Function} t */
  function skippedDetail(skipped, t) {
    if (skipped === null || typeof skipped !== 'object') return ''
    const parts = []
    if (skipped.ignored > 0) parts.push(t('workspace.skipIgnored', { count: ACC.fmt.num(skipped.ignored) }))
    if (skipped.oversize > 0) parts.push(t('workspace.skipOversize', { count: ACC.fmt.num(skipped.oversize) }))
    if (skipped.overLimit > 0) parts.push(t('workspace.skipLimit', { count: ACC.fmt.num(skipped.overLimit) }))
    if (skipped.unreadable > 0) parts.push(t('workspace.skipUnreadable', { count: ACC.fmt.num(skipped.unreadable) }))
    if (skipped.other > 0) parts.push(t('workspace.skipOther', { count: ACC.fmt.num(skipped.other) }))
    return parts.length === 0 ? t('workspace.skipNone') : `${t('workspace.skippedLabel')} ${parts.join('；')}`
  }

  /** @param {Record<string, any>} job @param {Function} t */
  function stateText(job, t) {
    if (job.state === 'scanning') return t('workspace.stateScanning')
    if (job.state === 'running' || job.state === 'ready') return t('workspace.stateReady')
    if (job.state === 'cancelled') return t('workspace.stateCancelled')
    if (job.state === 'failed') return t('workspace.stateFailed')
    return t('workspace.stateIdle')
  }

  ACC.registerPage({
    id: 'workspace',
    titleKey: 'nav.workspace',
    descriptionKey: 'nav.desc.workspace',
    icon: 'package',
    order: 20,
    group: 'edit',
    render: (props) => h(WorkspacePage, props),
  })
})()
