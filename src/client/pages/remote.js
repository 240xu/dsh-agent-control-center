/* Remote access page (module N) — one-click Cloudflare Tunnel for this DSH.
 *
 * The page is a wizard over the module's read/write split:
 *   1. Credentials: store a Cloudflare API token (never shown again), see the
 *      listener, the advertised URL and the proxy in effect;
 *   2. Target: pick the zone, type the public hostname, preview the exact steps;
 *   3. Apply: confirm, then create/reuse the tunnel, write ingress + DNS and
 *      receive the connector token, its command and a systemd unit;
 *   4. Verify: one HTTPS request to the public hostname to prove the path.
 *
 * The plugin starts no process, so the page ends with a handoff: the copyable
 * connector command is the only thing that actually runs cloudflared. */
(function remotePage() {
  const PAGE_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', padding: '8px 0' }
  const STACK_STYLE = { display: 'flex', flexDirection: 'column', gap: '8px' }
  const ROW_STYLE = { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: '8px' }
  const FIELD_STYLE = { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '0', flex: '1 1 180px' }
  const MUTED_STYLE = { color: 'var(--dsw-alias-label-secondary, inherit)', fontSize: '11px' }
  const CODE_STYLE = { margin: 0, padding: '8px', background: 'var(--acc-hover)', borderRadius: '6px', fontSize: '11px', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }

  /** @param {unknown} value @returns {boolean} */
  function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  /** Inline copy feedback; the host exposes no toast service to plugins. */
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
    const t = props.t
    const label = state === 'done' ? t('remote.copied') : state === 'failed' ? t('remote.copyFailed') : props.label || t('remote.copy')
    return h(C.Btn, { tone: 'ghost', onClick: copy, title: label }, label)
  }

  /** A field with a label, hint and one child control. */
  function Field(props) {
    return h(
      'div',
      { className: 'acc-field', style: FIELD_STYLE },
      h('label', { className: 'acc-label', htmlFor: props.id }, props.label),
      props.children,
      props.hint ? h('span', { style: MUTED_STYLE }, props.hint) : null,
    )
  }

  /** Credentials + deployment facts. */
  function StatusCard(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('remote.status', {}, context), [props.reloadKey])
    const [token, setToken] = ACC.useState('')
    const [busy, setBusy] = ACC.useState('')
    const [notice, setNotice] = ACC.useState(null)

    const save = () => {
      setBusy('save')
      setNotice(null)
      ACC.api('remote.setToken', { token })
        .then(() => {
          setToken('')
          setNotice({ kind: 'ok', text: t('remote.tokenSaved') })
          state.reload()
        })
        .catch((error) => setNotice({ kind: 'error', text: String(error.message || error), hint: error.hint }))
        .finally(() => setBusy(''))
    }
    const clear = () => {
      setBusy('clear')
      setNotice(null)
      ACC.api('remote.clearToken', {})
        .then(() => {
          setNotice({ kind: 'ok', text: t('remote.tokenCleared') })
          state.reload()
        })
        .catch((error) => setNotice({ kind: 'error', text: String(error.message || error), hint: error.hint }))
        .finally(() => setBusy(''))
    }

    const body = state.status === 'ready' ? (isRecord(state.data) ? state.data : {}) : {}
    const tokenInfo = isRecord(body.token) ? body.token : {}
    const listener = isRecord(body.listener) ? body.listener : null
    const notes = Array.isArray(body.notes) ? body.notes : []
    return h(
      C.Card,
      {
        title: t('remote.statusTitle'),
        subtitle: t('remote.statusSubtitle'),
        actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: state.reload, title: t('remote.refresh') }, t('remote.refresh')),
      },
      state.status === 'loading'
        ? h(C.Loading, { label: t('remote.loading') })
        : state.status === 'error'
          ? h(C.ErrorBox, { error: state.error, onRetry: state.reload })
          : h(
              'div',
              { style: STACK_STYLE },
              h(C.KeyValues, {
                items: [
                  {
                    label: t('remote.listener'),
                    value: listener === null ? '—' : `${String(listener.host || '?')}:${String(listener.port === null ? '?' : listener.port)}`,
                  },
                  { label: t('remote.advertised'), value: body.advertisedUrl ? h(C.Mono, { text: body.advertisedUrl }) : '—' },
                  { label: t('remote.target'), value: body.target ? h(C.Mono, { text: body.target }) : '—' },
                  {
                    label: t('remote.tokenState'),
                    value: tokenInfo.configured === true
                      ? h(C.Badge, { tone: 'success' }, t('remote.tokenConfigured', { source: String(tokenInfo.source || '?') }))
                      : h(C.Badge, { tone: 'warn' }, t('remote.tokenMissing')),
                  },
                  { label: t('remote.proxy'), value: body.proxy ? h(C.Mono, { text: body.proxy }) : h('span', { style: MUTED_STYLE }, t('remote.proxyEnv')) },
                ],
              }),
              h(
                'div',
                { style: ROW_STYLE },
                h(
                  Field,
                  { label: t('remote.tokenLabel'), id: 'acc-remote-token', hint: t('remote.tokenHint') },
                  h('input', {
                    id: 'acc-remote-token',
                    className: 'acc-input acc-mono',
                    type: 'password',
                    autoComplete: 'off',
                    spellCheck: 'false',
                    value: token,
                    placeholder: t('remote.tokenPlaceholder'),
                    onChange: (event) => setToken(event.target.value),
                  }),
                ),
                h(C.Btn, { tone: 'primary', disabled: busy !== '' || token.trim().length < 20, onClick: save }, t('remote.tokenSave')),
                tokenInfo.configured === true
                  ? h(C.Btn, { tone: 'danger', disabled: busy !== '', onClick: clear }, t('remote.tokenClear'))
                  : null,
              ),
              notice === null
                ? null
                : h(C.Notice, { tone: notice.kind === 'ok' ? 'success' : 'danger' }, `${notice.text}${notice.hint ? ` — ${notice.hint}` : ''}`),
              ...notes.map((note, index) => h('div', { key: `note-${index}`, style: MUTED_STYLE }, note)),
            ),
    )
  }

  /** Zone discovery; supplies the zone id used by preview/apply. */
  function ZonesCard(props) {
    const t = props.t
    const state = ACC.useAsync((context) => ACC.api('remote.zones', { force: props.reloadKey > 0 }, context), [props.reloadKey])
    if (state.status === 'loading') {
      return h(C.Card, { title: t('remote.zonesTitle'), subtitle: t('remote.zonesSubtitle') }, h(C.Loading, { label: t('remote.loading') }))
    }
    if (state.status === 'error') {
      return h(C.Card, { title: t('remote.zonesTitle'), subtitle: t('remote.zonesSubtitle') }, h(C.ErrorBox, { error: state.error, onRetry: state.reload }))
    }
    const data = isRecord(state.data) ? state.data : {}
    if (data.available === false) {
      return h(
        C.Card,
        { title: t('remote.zonesTitle'), subtitle: t('remote.zonesSubtitle') },
        h(C.Empty, { title: String(data.reason || t('remote.zonesUnavailable')), hint: String(data.hint || '') || t('remote.zonesEmptyHint'), icon: 'info' }),
      )
    }
    const zones = Array.isArray(data.zones) ? data.zones : []
    return h(
      C.Card,
      {
        title: t('remote.zonesTitle'),
        subtitle: t('remote.zonesSubtitle'),
        actions: h(C.Btn, { tone: 'ghost', icon: 'retry', onClick: state.reload, title: t('remote.zonesRefresh') }, t('remote.zonesRefresh')),
      },
      zones.length === 0
        ? h(C.Empty, { title: t('remote.zonesEmpty'), hint: t('remote.zonesEmptyHint'), icon: 'inbox' })
        : h(C.Table, {
            columns: [
              { key: 'name', label: t('remote.zoneName'), truncate: true },
              { key: 'status', label: t('remote.zoneStatus') },
              { key: 'accountName', label: t('remote.zoneAccount'), truncate: true },
              { key: 'id', label: t('remote.zoneId') },
              {
                key: 'use',
                label: t('remote.zoneUse'),
                render: (row) =>
                  h(
                    C.Btn,
                    {
                      tone: row.id === props.selectedZoneId ? 'primary' : 'ghost',
                      onClick: () => props.onSelect(row),
                    },
                    row.id === props.selectedZoneId ? t('remote.zoneSelected') : t('remote.zoneSelect'),
                  ),
              },
            ],
            rows: zones,
            rowKey: 'id',
            empty: null,
          }),
      data.tokenSource === 'env' ? h(C.Notice, { tone: 'info' }, t('remote.tokenFromEnv')) : null,
    )
  }

  /** Target form + preview + apply confirmation. */
  function SetupCard(props) {
    const t = props.t
    const [hostname, setHostname] = ACC.useState('')
    const [tunnelName, setTunnelName] = ACC.useState('')
    const [targetPort, setTargetPort] = ACC.useState('')
    const [preview, setPreview] = ACC.useState(null)
    const [previewError, setPreviewError] = ACC.useState(null)
    const [busy, setBusy] = ACC.useState('')
    const [result, setResult] = ACC.useState(props.result)
    ACC.useEffect(() => setResult(props.result), [props.result])
    const zoneId = props.selectedZoneId

    const paramsOf = () => ({
      ...(zoneId ? { zoneId } : {}),
      ...(hostname.trim() ? { hostname: hostname.trim() } : {}),
      ...(tunnelName.trim() ? { tunnelName: tunnelName.trim() } : {}),
      ...(targetPort.trim() ? { targetPort: Number(targetPort.trim()) } : {}),
    })

    const runPreview = () => {
      setBusy('preview')
      setPreviewError(null)
      ACC.api('remote.preview', paramsOf())
        .then((value) => {
          setPreview(value)
          if (isRecord(value) && Array.isArray(value.steps)) props.onResult(null)
        })
        .catch((error) => {
          setPreview(null)
          setPreviewError(error)
        })
        .finally(() => setBusy(''))
    }
    const runApply = () => {
      setBusy('apply')
      ACC.api('remote.apply', { ...paramsOf(), confirm: true })
        .then((value) => {
          setPreview(null)
          setResult(value)
          props.onResult(value)
        })
        .catch((error) => setPreviewError(error))
        .finally(() => setBusy(''))
    }

    const adequate = zoneId !== undefined && zoneId !== '' && hostname.trim().length > 0
    return h(
      C.Card,
      { title: t('remote.setupTitle'), subtitle: t('remote.setupSubtitle') },
      h(
        'div',
        { style: ROW_STYLE },
        h(
          Field,
          {
            label: t('remote.zoneLabel'),
            id: 'acc-remote-zone',
            hint: zoneId ? t('remote.zoneChosen') : t('remote.zoneHint'),
          },
          h('input', {
            id: 'acc-remote-zone',
            className: 'acc-input acc-mono',
            type: 'text',
            readOnly: true,
            value: zoneId || '',
            placeholder: t('remote.zonePlaceholder'),
          }),
        ),
        h(
          Field,
          { label: t('remote.hostnameLabel'), id: 'acc-remote-hostname', hint: t('remote.hostnameHint') },
          h('input', {
            id: 'acc-remote-hostname',
            className: 'acc-input acc-mono',
            type: 'text',
            value: hostname,
            placeholder: t('remote.hostnamePlaceholder'),
            onChange: (event) => setHostname(event.target.value),
          }),
        ),
        h(
          Field,
          { label: t('remote.tunnelNameLabel'), id: 'acc-remote-tunnel', hint: t('remote.tunnelNameHint') },
          h('input', {
            id: 'acc-remote-tunnel',
            className: 'acc-input acc-mono',
            type: 'text',
            value: tunnelName,
            placeholder: t('remote.tunnelNamePlaceholder'),
            onChange: (event) => setTunnelName(event.target.value),
          }),
        ),
        h(
          Field,
          { label: t('remote.portLabel'), id: 'acc-remote-port', hint: t('remote.portHint') },
          h('input', {
            id: 'acc-remote-port',
            className: 'acc-input acc-mono',
            type: 'number',
            min: '1',
            max: '65535',
            value: targetPort,
            placeholder: t('remote.portPlaceholder'),
            onChange: (event) => setTargetPort(event.target.value),
          }),
        ),
      ),
      h(
        'div',
        { style: ROW_STYLE },
        h(C.Btn, { tone: 'default', disabled: busy !== '' || !adequate, onClick: runPreview }, t('remote.preview')),
        h(
          C.Btn,
          {
            tone: 'primary',
            disabled: busy !== '' || !adequate || preview === null,
            onClick: runApply,
            title: preview === null ? t('remote.applyNeedsPreview') : t('remote.applyTitle'),
          },
          t('remote.apply'),
        ),
        h(C.Btn, { tone: 'ghost', disabled: busy !== '' || !adequate, onClick: runPreview, title: t('remote.retryPreview') }, t('remote.retryPreview')),
      ),
      busy !== '' ? h(C.Loading, { label: t(busy === 'apply' ? 'remote.applying' : 'remote.previewing') }) : null,
      previewError !== null ? h(C.ErrorBox, { error: previewError, onRetry: runPreview }) : null,
      preview !== null
        ? h(
            'div',
            { style: STACK_STYLE },
            h('h4', { style: { margin: 0 } }, t('remote.previewTitle')),
            h(
              'ul',
              { style: { margin: 0, paddingInlineStart: '18px' } },
              (Array.isArray(preview.steps) ? preview.steps : []).map((step, index) =>
                h('li', { key: `step-${index}`, style: { fontSize: '12px' } }, `${String(step.action)} — ${String(step.detail)}`),
              ),
            ),
            (Array.isArray(preview.warnings) ? preview.warnings : []).length === 0
              ? null
              : h(C.Notice, { tone: 'warn' }, (preview.warnings || []).join(' · ')),
            h('div', { style: MUTED_STYLE }, t('remote.previewReadOnly')),
            h('pre', { style: CODE_STYLE }, JSON.stringify({ ingress: preview.ingress, dns: preview.dns }, null, 2)),
          )
        : null,
    )
  }

  /** Handoff: connector token + commands + verification. */
  function ResultCard(props) {
    const t = props.t
    const result = props.result
    const [verify, setVerify] = ACC.useState(null)
    const [busy, setBusy] = ACC.useState(false)
    if (!isRecord(result)) {
      return h(
        C.Card,
        { title: t('remote.resultTitle'), subtitle: t('remote.resultSubtitle') },
        h(C.Empty, { title: t('remote.resultEmpty'), hint: t('remote.resultEmptyHint'), icon: 'remote' }),
      )
    }
    const connector = isRecord(result.connector) ? result.connector : {}
    const steps = Array.isArray(result.steps) ? result.steps : []
    const nextSteps = Array.isArray(result.nextSteps) ? result.nextSteps : []
    const runVerify = () => {
      setBusy(true)
      ACC.api('remote.verify', { hostname: result.hostname })
        .then((value) => setVerify(value))
        .catch((error) => setVerify({ available: false, reason: String(error.message || error), hint: error.hint }))
        .finally(() => setBusy(false))
    }
    return h(
      C.Card,
      {
        title: t('remote.resultTitle'),
        subtitle: t('remote.resultSubtitle'),
        actions: h(C.Btn, { tone: 'default', disabled: busy, onClick: runVerify }, busy ? t('remote.verifying') : t('remote.verify')),
      },
      h(
        'div',
        { style: STACK_STYLE },
        h(C.KeyValues, {
          items: [
            { label: t('remote.publicUrl'), value: h(C.Mono, { text: String(result.publicUrl || '') }) },
            { label: t('remote.tunnel'), value: `${String(result.tunnelName || '')} · ${String(result.tunnelId || '')}` },
            { label: t('remote.ingressPort'), value: String(result.targetPort || '') },
          ],
        }),
        ...steps.map((step, index) => h('div', { key: `done-${index}`, style: MUTED_STYLE }, `✓ ${step}`)),
        h('h4', { style: { margin: 0 } }, t('remote.connectorTitle')),
        h(C.Notice, { tone: 'warn' }, t('remote.connectorWarning')),
        h(
          'div',
          { style: ROW_STYLE },
          h('label', { className: 'acc-label' }, t('remote.connectorToken')),
          CopyButton({ t, text: String(connector.token || ''), label: t('remote.copyToken') }),
        ),
        h('pre', { style: CODE_STYLE }, String(connector.token || '')),
        h(
          'div',
          { style: ROW_STYLE },
          h('label', { className: 'acc-label' }, t('remote.connectorCommand')),
          CopyButton({ t, text: String(connector.command || '') }),
          CopyButton({ t, text: String(connector.dockerCommand || ''), label: t('remote.copyDocker') }),
          CopyButton({ t, text: String(connector.systemdUnit || ''), label: t('remote.copyUnit') }),
        ),
        h('pre', { style: CODE_STYLE }, String(connector.command || '')),
        h('pre', { style: CODE_STYLE }, String(connector.systemdUnit || '')),
        nextSteps.length === 0
          ? null
          : h(
              'ul',
              { style: { margin: 0, paddingInlineStart: '18px' } },
              nextSteps.map((step, index) => h('li', { key: `next-${index}`, style: { fontSize: '12px' } }, step)),
            ),
        verify === null
          ? null
          : verify.available === false
            ? h(C.Notice, { tone: 'danger' }, `${String(verify.reason || '')}${verify.hint ? ` — ${String(verify.hint)}` : ''}`)
            : h(
                C.Notice,
                { tone: verify.reachable === true ? 'success' : 'warn' },
                verify.reachable === true
                  ? t('remote.verifyOk', { status: String(verify.status), url: String(verify.url) })
                  : t('remote.verifyFailed', { status: String(verify.status ?? '—'), url: String(verify.url) }),
              ),
        verify !== null && verify.reachable === true && verify.hint ? h('div', { style: MUTED_STYLE }, String(verify.hint)) : null,
      ),
    )
  }

  /** Current tunnels of the selected account, for reuse visibility. */
  function TunnelsCard(props) {
    const t = props.t
    const accountId = props.accountId
    const state = ACC.useAsync(
      (context) => (accountId ? ACC.api('remote.tunnels', { accountId }, context) : Promise.resolve({ available: false })),
      [accountId],
    )
    if (!accountId) return null
    return h(
      C.Card,
      { title: t('remote.tunnelsTitle'), subtitle: t('remote.tunnelsSubtitle') },
      state.status === 'loading'
        ? h(C.Loading, { label: t('remote.loading') })
        : state.status === 'error'
          ? h(C.ErrorBox, { error: state.error, onRetry: state.reload })
          : (() => {
              const data = isRecord(state.data) ? state.data : {}
              if (data.available === false) return h(C.Empty, { title: String(data.reason || t('remote.zonesUnavailable')), hint: String(data.hint || '') || t('remote.zonesEmptyHint'), icon: 'info' })
              const rows = Array.isArray(data.tunnels) ? data.tunnels : []
              return rows.length === 0
                ? h(C.Empty, { title: t('remote.tunnelsEmpty'), hint: t('remote.tunnelsEmptyHint'), icon: 'inbox' })
                : h(C.Table, {
                    columns: [
                      { key: 'name', label: t('remote.tunnelsName'), truncate: true },
                      {
                        key: 'running',
                        label: t('remote.tunnelsRunning'),
                        render: (row) => h(C.Badge, { tone: row.running === true ? 'success' : 'warn' }, row.running === true ? t('remote.tunnelOnline') : t('remote.tunnelOffline')),
                      },
                      { key: 'id', label: t('remote.tunnelsId'), truncate: true },
                    ],
                    rows,
                    rowKey: 'id',
                    empty: null,
                  })
            })(),
    )
  }

  function RemotePage(props) {
    const t = props.t
    const [reloadKey, setReloadKey] = ACC.useState(0)
    const [zone, setZone] = ACC.useState(null)
    const [result, setResult] = ACC.useState(null)
    return h(
      'div',
      { style: PAGE_STYLE, 'data-acc-page': 'remote' },
      h(C.Notice, { tone: 'info' }, t('remote.policy')),
      h(StatusCard, { t, reloadKey, onStatusChanged: () => setReloadKey((value) => value + 1) }),
      h(ZonesCard, {
        t,
        reloadKey,
        selectedZoneId: zone ? zone.id : undefined,
        onSelect: (row) => setZone({ id: String(row.id || ''), name: String(row.name || ''), accountId: String(row.accountId || '') }),
      }),
      h(SetupCard, {
        t,
        selectedZoneId: zone ? zone.id : undefined,
        result,
        onResult: (value) => {
          setResult(value)
          setReloadKey((key) => key + 1)
        },
      }),
      h(ResultCard, { t, result }),
      h(TunnelsCard, { t, accountId: zone ? zone.accountId : '' }),
    )
  }

  ACC.registerPage({
    id: 'remote',
    titleKey: 'nav.remote',
    descriptionKey: 'nav.desc.remote',
    icon: 'remote',
    order: 100,
    group: 'maintain',
    render: (props) => h(RemotePage, props),
  })
})()
