/**
 * N · Remote access — one-click Cloudflare Tunnel setup for this DSH listener.
 *
 * The host advertises `publicUrl ?? listener origin`. A listener bound to
 * `127.0.0.1` therefore has no address another device can use, and the host's
 * own Remote connection panel reports it as unreachable. This module closes that
 * gap from inside the deployment instead of asking the user to follow a runbook:
 *
 *   1. `remote.status`      — local facts only (listener, advertised URL, whether
 *                             a Cloudflare token is available, proxy setting);
 *   2. `remote.zones` / `remote.tunnels` — read Cloudflare's account inventory;
 *   3. `remote.preview`     — compute the exact steps for one hostname without
 *                             writing anything (tunnel reuse, DNS collision, token
 *                             validity, target port);
 *   4. `remote.apply`       — create/reuse the tunnel, write its ingress config,
 *                             upsert the CNAME, and return the connector token
 *                             plus the command that starts the connector;
 *   5. `remote.verify`      — one HTTPS request to the public hostname to prove
 *                             the path works end to end.
 *
 * Deliberate limits:
 *   - The plugin starts no process. It returns the connector token and the exact
 *     `cloudflared` command (and a ready systemd unit) so the deployment decides
 *     who runs the connector. Nothing here can run code from a browser request.
 *   - The API token is stored in the plugin's own storage document (mode 600) or
 *     read from `CLOUDFLARE_API_TOKEN`; it is never echoed in a response, an
 *     audit record, or an error hint.
 *   - Every read answers `available: false` plus a reason instead of guessing
 *     when no token is configured; only invalid caller input raises.
 *
 * @module dsh-agent-control-center/modules/remote
 */
import { getJson } from '../core/quota-http.js'

/** Module id, also the prefix of every method name. */
const MODULE_ID = 'remote'
/** Navigation order: after templates (80) and before the read-only pages. */
const MODULE_ORDER = 85
/** Cloudflare v4 API root. Fixed: this is a published protocol endpoint. */
const API_BASE = 'https://api.cloudflare.com/client/v4'
/** Environment fallback so a deployment can inject the token without storage. */
const TOKEN_ENV = 'CLOUDFLARE_API_TOKEN'
/** Cloudflare API tokens are opaque strings; the bounds catch typos only. */
const MIN_TOKEN_LENGTH = 20
const MAX_TOKEN_LENGTH = 4096
/** A zone/tunnel inventory is small; the caps bound a pathological account. */
const MAX_ACCOUNTS = 20
const MAX_ZONES = 200
const MAX_TUNNELS = 100
/** Inventory reads are cached briefly so a page refresh does not hammer the API. */
const CACHE_MS = 60_000
/** One API call: Cloudflare answers in tens of milliseconds, congestion is not ours. */
const API_TIMEOUT_MS = 20_000
/** A tunnel name is `<prefix>-<hostname>`, DNS-safe. */
const TUNNEL_NAME_MAX = 60
/** Hostname labels are DNS names; 253 bytes is the wire limit. */
const HOSTNAME_MAX = 253
/** A DSH listener port is a TCP port; 0 would let the OS pick and cannot be forwarded. */
const PORT_MIN = 1
const PORT_MAX = 65535
/** Ingress needs a final catch-all rule; this is the documented shape. */
const CATCH_ALL_SERVICE = 'http_status:404'
/** `*.cfargotunnel.com` is how a CNAME points at a named tunnel. */
const TUNNEL_TARGET_SUFFIX = 'cfargotunnel.com'

/** Loopback names a connector may forward to without leaving the machine. */
const LOOPBACK_TARGETS = new Set(['127.0.0.1', '::1', 'localhost'])

/**
 * Cloudflare answers `{ success, errors[], result }`. A failed call still has
 * HTTP 200 for some endpoints, so `success` is the authority on outcome.
 * @param {unknown} body
 * @param {string} fallbackText
 * @returns {{ ok: boolean, result: unknown, errors: Array<{ code: number, message: string }>, messages: string[] }}
 */
function parseApiBody(body, fallbackText) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, result: null, errors: [{ code: 0, message: fallbackText }], messages: [] }
  }
  const doc = /** @type {Record<string, unknown>} */ (body)
  const errors = []
  if (Array.isArray(doc.errors)) {
    for (const entry of doc.errors.slice(0, 20)) {
      if (entry === null || typeof entry !== 'object') continue
      const record = /** @type {Record<string, unknown>} */ (entry)
      errors.push({ code: typeof record.code === 'number' ? record.code : 0, message: String(record.message ?? '') })
    }
  }
  const messages = Array.isArray(doc.messages) ? doc.messages.slice(0, 20).map((entry) => String(entry)) : []
  const ok = doc.success === true
  return { ok, result: doc.result ?? null, errors: ok || errors.length > 0 ? errors : [{ code: 0, message: fallbackText }], messages }
}

/** Cloudflare error codes that deserve their own copy instead of a raw message. */
const ERROR_HINTS = Object.freeze({
  1000: '令牌无效或已撤销：请重新创建具备 Zone:DNS:Edit 与 Account:Cloudflare Tunnel:Edit 的令牌',
  9109: '令牌缺少所需权限：需要 Account:Cloudflare Tunnel:Edit 与 Zone:DNS:Edit',
  9103: '令牌未被授权访问该资源：确认账号与 zone 归属',
  10405: '该 DNS 记录已存在：改用覆盖（upsert）或换一个子域',
  1061: '账号内已有同名隧道：换一个隧道名，或选择复用已有隧道',
  1224: '该 hostname 已绑定到别的 ingress 规则：先在 Cloudflare 后台清理冲突',
})

/**
 * Turn one Cloudflare failure into user-facing copy. The raw message is kept
 * only after redaction: a token can appear in a Cloudflare error echo.
 * @param {{ errors: Array<{ code: number, message: string }> }} parsed
 * @param {any} util
 * @param {string} [secret] token to strip even when it does not match util's patterns
 * @returns {{ code: number, message: string, hint: string }}
 */
function explainApiFailure(parsed, util, secret) {
  const first = parsed.errors[0] ?? { code: 0, message: 'Cloudflare 未返回错误详情' }
  const known = ERROR_HINTS[first.code]
  let raw = String(first.message ?? '')
  if (typeof secret === 'string' && secret.length > 0) raw = raw.split(secret).join('[redacted]')
  return {
    code: first.code,
    message: util.redact(raw, 200) || 'Cloudflare 拒绝了该请求',
    ...(known === undefined ? {} : { hint: known }),
  }
}

/**
 * Build the connector command and a systemd unit for one tunnel. Kept pure so
 * the exact text is testable; the token is interpolated only here.
 * @param {{ token: string, label: string }} input
 * @returns {{ command: string, systemdUnit: string, dockerCommand: string }}
 */
export function connectorSnippets(input) {
  const token = input.token
  const label = input.label
  return {
    command: `cloudflared tunnel run --token ${token}`,
    dockerCommand: `docker run --rm --network host cloudflare/cloudflared:latest tunnel run --token ${token}`,
    systemdUnit: [
      '[Unit]',
      `Description=Cloudflare Tunnel connector (${label})`,
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      'Restart=always',
      'RestartSec=5',
      `ExecStart=/usr/bin/cloudflared tunnel run --token ${token}`,
      '',
      '[Install]',
      'WantedBy=multi-user.target',
    ].join('\n'),
  }
}

/**
 * Whether one hostname candidate is usable for a tunnel: a DNS name with at
 * least two labels, no scheme, no wildcard, no port.
 * @param {string} value
 * @returns {boolean}
 */
export function isDnsHostname(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > HOSTNAME_MAX) return false
  if (value !== value.toLowerCase()) return false
  if (value.includes('*') || value.includes(':') || value.includes('/') || value.includes(' ')) return false
  const labels = value.split('.')
  if (labels.length < 2) return false
  return labels.every((label) => label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

/** @param {any} core */
function createModule(core) {
  const { util, errors } = core
  /** @type {Map<string, { at: number, value: any }>} */
  const cache = new Map()

  /** @param {string} key @returns {any} a cached value while it is fresh */
  function cached(key) {
    const entry = cache.get(key)
    if (entry === undefined || Date.now() - entry.at >= CACHE_MS) return undefined
    return entry.value
  }

  /** @param {string} key @param {any} value */
  function remember(key, value) {
    cache.set(key, { at: Date.now(), value })
    return value
  }

  /**
   * The stored token, or the environment fallback. Only the raw value leaves
   * this function; callers must never put it in a response.
   * @returns {{ token: string, source: 'state' | 'env' } | null}
   */
  async function resolveToken() {
    let stored = ''
    try {
      const state = await core.storage.readState()
      const remote = state.remote
      if (remote !== null && typeof remote === 'object' && !Array.isArray(remote)) {
        const value = /** @type {Record<string, unknown>} */ (remote).cloudflareToken
        if (typeof value === 'string') stored = value
      }
    } catch {
      // A broken state document must not hide the environment fallback.
      stored = ''
    }
    if (stored.length >= MIN_TOKEN_LENGTH) return { token: stored, source: 'state' }
    const env = process.env[TOKEN_ENV]
    if (typeof env === 'string' && env.length >= MIN_TOKEN_LENGTH) return { token: env, source: 'env' }
    return null
  }

  /** @returns {{ http?: string, https?: string } | undefined} */
  function proxyOption() {
    const configured = core.config?.remoteProxy
    if (typeof configured !== 'string' || configured.length === 0) return undefined
    return { http: configured, https: configured }
  }

  /**
   * One Cloudflare API call. `core.remoteTransport` is the test seam; production
   * uses the shared outbound JSON helper, which already implements proxy CONNECT.
   * @param {{ method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: unknown, token: string }} input
   * @returns {Promise<{ ok: boolean, status: number, result: unknown, errors: Array<{ code: number, message: string }> }>}
   */
  async function api(input, options = {}) {
    const url = `${API_BASE}${input.path}`
    const method = input.method ?? 'GET'
    const body = input.body === undefined ? undefined : JSON.stringify(input.body)
    /** @type {Record<string, string>} */
    const headers = { Authorization: `Bearer ${input.token}` }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let response
    if (typeof core.remoteTransport === 'function') {
      response = await core.remoteTransport({ url, method, headers, body, proxy: proxyOption(), timeoutMs: API_TIMEOUT_MS })
    } else {
      const raw = await getJson(url, {
        method,
        headers,
        body,
        proxy: proxyOption(),
        timeoutMs: options.timeoutMs ?? API_TIMEOUT_MS,
        maxBytes: 1024 * 1024,
      })
      response = { status: raw.status, body: raw.body }
    }
    let parsed
    try {
      parsed = JSON.parse(response.body ?? '')
    } catch {
      parsed = { success: false, errors: [{ code: 0, message: 'Cloudflare 返回了非 JSON 响应' }], result: null }
    }
    const outcome = parseApiBody(parsed, `Cloudflare 返回 HTTP ${response.status}`)
    return { ...outcome, status: response.status }
  }

  /**
   * Run one API call and raise a structured failure. Reads use this when the
   * caller asked for them explicitly (zones/tunnels), while status stays local.
   * @param {{ method?: string, path: string, body?: unknown, token: string }} input
   * @returns {Promise<unknown>} the `result` field
   */
  async function mustApi(input) {
    let response
    try {
      response = await api(input)
    } catch (error) {
      throw errors.notReady('无法连接 Cloudflare API', {
        hint: util.redact(`出网失败：${String(error?.message ?? error)}。若本机需代理，请设置 config.remoteProxy 或 HTTPS_PROXY`, 200),
      })
    }
    if (!response.ok) {
      const failure = explainApiFailure(response, util, input.token)
      throw new errors.ApiError('not_ready', `Cloudflare 拒绝请求（${failure.code}）：${failure.message}`, {
        hint: failure.hint ?? '检查令牌权限与账号归属后重试',
        details: { cloudflareCode: failure.code },
      })
    }
    return response.result
  }

  /**
   * Local deployment facts. No network request: the page must stay useful when
   * the API is unreachable or no token exists yet.
   * @returns {Promise<Record<string, unknown>>}
   */
  async function statusMethod() {
    const resolved = await resolveToken()
    let listener = null
    try {
      const server = core.ctx.get('webServer')
      if (server !== null && server !== undefined) {
        listener = {
          host: typeof server.host === 'string' ? server.host : null,
          port: typeof server.port === 'number' ? server.port : null,
          protocol: typeof server.protocol === 'string' ? server.protocol : null,
        }
      }
    } catch {
      listener = null
    }
    let advertisedUrl = null
    try {
      const webApp = core.ctx.get('webApp')
      if (webApp !== null && webApp !== undefined && typeof webApp.getAdvertisedUrl === 'function') {
        const value = webApp.getAdvertisedUrl()
        advertisedUrl = typeof value === 'string' ? util.redact(value, 300) : null
      }
    } catch {
      advertisedUrl = null
    }
    const port = listener !== null && typeof listener.port === 'number' ? listener.port : null
    const target = port === null ? null : `http://127.0.0.1:${port}`
    const loopback = listener !== null && typeof listener.host === 'string' ? LOOPBACK_TARGETS.has(listener.host) : false
    /** @type {string[]} */
    const notes = []
    if (target === null) notes.push('宿主未提供 webServer 端口：apply 时必须显式传入 targetPort')
    if (advertisedUrl === null) notes.push('宿主未公布对外地址：设置 web-runtime 的 publicUrl 或使用本功能建立的隧道域名')
    if (advertisedUrl !== null && advertisedUrl.includes('127.0.0.1')) {
      notes.push('宿主公布的地址是回环地址：其他设备无法访问，这正是需要隧道的原因')
    }
    notes.push('插件不启动任何进程：apply 只创建隧道与 DNS，并返回连接器令牌与启动命令')
    return {
      available: true,
      token: {
        configured: resolved !== null,
        source: resolved === null ? null : resolved.source,
        env: TOKEN_ENV,
      },
      proxy: typeof core.config?.remoteProxy === 'string' ? util.redact(core.config.remoteProxy, 120) : '',
      listener,
      target,
      loopbackListener: loopback,
      advertisedUrl,
      cached: false,
      notes,
      generatedAt: new Date().toISOString(),
    }
  }

  /**
   * Store one Cloudflare API token in the plugin's own document. The value is
   * never returned; `status` reports only that a token exists and where it came from.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function setTokenMethod(params) {
    const input = util.paramsObject(params)
    const token = util.strParam(input, 'token', { max: MAX_TOKEN_LENGTH }).trim()
    if (token.length < MIN_TOKEN_LENGTH) {
      throw errors.badRequest(`令牌长度不足（至少 ${MIN_TOKEN_LENGTH} 字符）`, { hint: '在 Cloudflare 后台 Create Token 页面复制 API 令牌原文' })
    }
    if (!/^[A-Za-z0-9_.~-]+$/.test(token)) {
      throw errors.badRequest('令牌包含非法字符', { hint: 'API 令牌只含字母、数字、下划线、连字符与点号；不要粘贴整段 curl 命令' })
    }
    await core.storage.updateState((state) => {
      /** @type {Record<string, unknown>} */
      const draft = state
      draft.remote = { cloudflareToken: token, savedAt: new Date().toISOString() }
      return draft
    })
    await core.storage.audit({ op: 'remote.token', target: 'state.remote', result: 'ok', detail: '已保存 Cloudflare API 令牌（值不入审计）' })
    cache.clear()
    return { ok: true, configured: true, source: 'state' }
  }

  /** @returns {Promise<Record<string, unknown>>} */
  async function clearTokenMethod() {
    await core.storage.updateState((state) => {
      /** @type {Record<string, unknown>} */
      const draft = state
      if (draft.remote !== undefined) delete draft.remote
      return draft
    })
    await core.storage.audit({ op: 'remote.token', target: 'state.remote', result: 'ok', detail: '已清除 Cloudflare API 令牌' })
    cache.clear()
    const resolved = await resolveToken()
    return { ok: true, configured: resolved !== null, source: resolved === null ? null : resolved.source }
  }

  /**
   * Verify the token and list the zones it can edit. Zones carry their account,
   * which is the account a tunnel must be created in.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function zonesMethod(params) {
    const input = util.paramsObject(params)
    const resolved = await resolveToken()
    const notConfigured = {
      available: false,
      reason: '未配置 Cloudflare API 令牌',
      hint: `在页面保存令牌，或导出环境变量 ${TOKEN_ENV} 后重启 DSH`,
      env: TOKEN_ENV,
    }
    if (resolved === null) return notConfigured
    if (input.force !== true) {
      const hit = cached('zones')
      if (hit !== undefined) return { ...hit, cached: true }
    }
    const verify = await api({ path: '/user/tokens/verify', token: resolved.token })
    if (!verify.ok) {
      const failure = explainApiFailure(verify, util, resolved.token)
      return {
        available: false,
        reason: `令牌校验失败（${failure.code}）：${failure.message}`,
        hint: failure.hint ?? '重新创建令牌后保存',
      }
    }
    const zones = await mustApi({ path: '/zones?per_page=100', token: resolved.token })
    const list = Array.isArray(zones) ? zones : []
    /** @type {Array<Record<string, unknown>>} */
    const rows = []
    /** @type {Map<string, { id: string, name: string }>} */
    const accounts = new Map()
    for (const zone of list.slice(0, MAX_ZONES)) {
      if (zone === null || typeof zone !== 'object') continue
      const record = /** @type {Record<string, unknown>} */ (zone)
      const account = record.account !== null && typeof record.account === 'object' ? /** @type {Record<string, unknown>} */ (record.account) : null
      const accountId = account === null ? '' : String(account.id ?? '')
      if (accountId.length > 0) accounts.set(accountId, { id: accountId, name: String(account.name ?? '') })
      rows.push({
        id: String(record.id ?? ''),
        name: String(record.name ?? ''),
        status: String(record.status ?? ''),
        accountId,
        accountName: account === null ? '' : String(account.name ?? ''),
        type: String(record.type ?? ''),
      })
      if (rows.length >= MAX_ZONES) break
    }
    const value = {
      available: true,
      tokenSource: resolved.source,
      tokenStatus: String((/** @type {Record<string, unknown>} */ (verify.result ?? {})).status ?? 'active'),
      accounts: [...accounts.values()].slice(0, MAX_ACCOUNTS),
      zones: rows,
      generatedAt: new Date().toISOString(),
    }
    return remember('zones', value)
  }

  /**
   * Named tunnels of one account, with their current ingress hostnames so the
   * page can show reuse instead of blindly creating a second tunnel.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function tunnelsMethod(params) {
    const input = util.paramsObject(params)
    const resolved = await resolveToken()
    if (resolved === null) {
      return { available: false, reason: '未配置 Cloudflare API 令牌', hint: `保存令牌或导出 ${TOKEN_ENV}` }
    }
    const accountId = util.strParam(input, 'accountId', { max: 64 })
    if (!/^[a-f0-9]{16,64}$/i.test(accountId)) throw errors.badRequest('accountId 不是合法的账号标识')
    if (input.force !== true) {
      const hit = cached(`tunnels:${accountId}`)
      if (hit !== undefined) return { ...hit, cached: true }
    }
    const result = await mustApi({ path: `/accounts/${accountId}/cfd_tunnel?is_deleted=false&per_page=100`, token: resolved.token })
    const list = Array.isArray(result) ? result : []
    /** @type {Array<Record<string, unknown>>} */
    const rows = []
    for (const tunnel of list.slice(0, MAX_TUNNELS)) {
      if (tunnel === null || typeof tunnel !== 'object') continue
      const record = /** @type {Record<string, unknown>} */ (tunnel)
      const connections = Array.isArray(record.connections) ? record.connections.length : 0
      rows.push({
        id: String(record.id ?? ''),
        name: String(record.name ?? ''),
        status: String(record.status ?? ''),
        createdAt: typeof record.created_at === 'string' ? record.created_at : null,
        connections,
        running: connections > 0,
        target: `${String(record.id ?? '')}.${TUNNEL_TARGET_SUFFIX}`,
      })
    }
    const value = { available: true, accountId, tunnels: rows, generatedAt: new Date().toISOString() }
    return remember(`tunnels:${accountId}`, value)
  }

  /**
   * Resolve the tunnel the request intends: an explicit id, an exact name, or a
   * reused tunnel already serving the same hostname.
   * @param {Array<Record<string, unknown>>} tunnels
   * @param {{ tunnelId?: string, tunnelName?: string }} want
   * @returns {Record<string, unknown> | undefined}
   */
  function pickTunnel(tunnels, want) {
    if (typeof want.tunnelId === 'string' && want.tunnelId.length > 0) {
      return tunnels.find((tunnel) => tunnel.id === want.tunnelId)
    }
    const name = typeof want.tunnelName === 'string' ? want.tunnelName : ''
    if (name.length > 0) return tunnels.find((tunnel) => tunnel.name === name)
    return undefined
  }

  /**
   * Compute the plan for one hostname: which tunnel would be created or reused,
   * what the ingress rules become, whether DNS needs a create or an overwrite.
   * Reads Cloudflare; writes nothing.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function previewMethod(params) {
    const input = util.paramsObject(params)
    const resolved = await resolveToken()
    if (resolved === null) {
      return { available: false, reason: '未配置 Cloudflare API 令牌', hint: `保存令牌或导出 ${TOKEN_ENV}` }
    }
    const zoneId = util.strParam(input, 'zoneId', { max: 64 })
    const hostname = util.strParam(input, 'hostname', { max: HOSTNAME_MAX }).trim().toLowerCase()
    if (!isDnsHostname(hostname)) throw errors.badRequest('hostname 不是合法的裸域名', { hint: '例如 dsh.example.com：不要带 https://、路径或端口' })
    const targetPort = util.numParam(input, 'targetPort', { min: PORT_MIN, max: PORT_MAX, fallback: 0 })
    const listenerPort = await listenerPortNumber()
    const port = targetPort > 0 ? targetPort : listenerPort
    if (port === null || port < PORT_MIN) {
      throw errors.badRequest('无法确定转发目标端口', { hint: '宿主未提供 webServer 端口，请显式传入 targetPort' })
    }
    const tunnels = await mustApi({ path: `/accounts/${(await accountOfZone(zoneId, resolved.token))}/cfd_tunnel?is_deleted=false&per_page=100`, token: resolved.token })
    const list = Array.isArray(tunnels) ? tunnels : []
    /** @type {Array<Record<string, unknown>>} */
    const normalised = []
    for (const tunnel of list.slice(0, MAX_TUNNELS)) {
      if (tunnel === null || typeof tunnel !== 'object') continue
      const record = /** @type {Record<string, unknown>} */ (tunnel)
      normalised.push({
        id: String(record.id ?? ''),
        name: String(record.name ?? ''),
        status: String(record.status ?? ''),
        running: Array.isArray(record.connections) && record.connections.length > 0,
      })
    }
    const name = tunnelNameFor(input, hostname)
    const reusable = pickTunnel(normalised, { tunnelId: util.safeString(input.tunnelId), tunnelName: name })
    const ingress = await existingIngress(zoneId, reusable, resolved.token)
    /** @type {Array<Record<string, string>>} */
    const rules = []
    const kept = Array.isArray(ingress) ? ingress.filter((rule) => typeof rule.hostname === 'string' && rule.hostname !== hostname) : []
    for (const rule of kept) rules.push({ hostname: String(rule.hostname), service: String(rule.service ?? '') })
    rules.push({ hostname, service: `http://127.0.0.1:${port}` })
    rules.push({ service: CATCH_ALL_SERVICE })
    const dns = await findDnsRecord(zoneId, hostname, resolved.token)
    const steps = [
      reusable === undefined
        ? { id: 'tunnel', action: 'create', detail: `创建隧道 ${name}` }
        : { id: 'tunnel', action: 'reuse', detail: `复用隧道 ${name}（${reusable.id}）` },
      { id: 'ingress', action: 'write', detail: `写入 ${rules.length} 条 ingress 规则，最后一条为 ${CATCH_ALL_SERVICE}` },
      dns === null
        ? { id: 'dns', action: 'create', detail: `创建 CNAME ${hostname} → <tunnel>.${TUNNEL_TARGET_SUFFIX}` }
        : { id: 'dns', action: 'overwrite', detail: `覆盖已有记录 ${dns.id}（当前 ${dns.content}）` },
      { id: 'connector', action: 'handoff', detail: '返回连接器令牌与启动命令；插件不启动进程' },
      { id: 'verify', action: 'read', detail: `HTTPS GET https://${hostname}/ 期望 200/401/302` },
    ]
    /** @type {string[]} */
    const warnings = []
    if (dns !== null && dns.proxied === false) warnings.push('该 DNS 记录当前为灰云（DNS-only）：隧道 CNAME 必须是橙云，apply 会改为 proxied')
    if (dns !== null && !String(dns.content ?? '').endsWith(`.${TUNNEL_TARGET_SUFFIX}`)) {
      warnings.push(`该 DNS 记录已指向 ${String(dns.content ?? '')}：覆盖后原站点将改走本隧道`)
    }
    if (reusable !== undefined && reusable.running === false) warnings.push('复用隧道当前无连接器在线：apply 后需启动 cloudflared 才会生效')
    return {
      available: true,
      zoneId,
      hostname,
      targetPort: port,
      tunnel: { name, mode: reusable === undefined ? 'create' : 'reuse', id: reusable === undefined ? null : reusable.id },
      ingress: rules,
      dns: dns === null ? null : { id: dns.id, type: dns.type, content: dns.content, proxied: dns.proxied },
      steps,
      warnings,
      publicUrl: `https://${hostname}/`,
      writesNothing: true,
      generatedAt: new Date().toISOString(),
    }
  }

  /**
   * Carry out the plan. Writes Cloudflare resources only; the connector stays the
   * deployment's job. Serialised with the plugin's cross-process lock so two
   * page clicks cannot create two tunnels.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function applyMethod(params) {
    const input = util.paramsObject(params)
    if (input.confirm !== true) {
      throw errors.badRequest('apply 需要 confirm:true', { hint: '先调用 remote.preview 查看将写入的步骤' })
    }
    const resolved = await resolveToken()
    if (resolved === null) {
      throw errors.notReady('未配置 Cloudflare API 令牌', { hint: `在页面保存令牌，或导出 ${TOKEN_ENV} 后重启 DSH` })
    }
    const zoneId = util.strParam(input, 'zoneId', { max: 64 })
    const hostname = util.strParam(input, 'hostname', { max: HOSTNAME_MAX }).trim().toLowerCase()
    if (!isDnsHostname(hostname)) throw errors.badRequest('hostname 不是合法的裸域名')
    const targetPort = util.numParam(input, 'targetPort', { min: PORT_MIN, max: PORT_MAX, fallback: 0 })
    const listenerPort = await listenerPortNumber()
    const port = targetPort > 0 ? targetPort : listenerPort
    if (port === null || port < PORT_MIN) throw errors.badRequest('无法确定转发目标端口', { hint: '显式传入 targetPort' })

    return await core.storage.withLock('remote', async () => {
      const accountId = await accountOfZone(zoneId, resolved.token)
      const tunnels = await mustApi({ path: `/accounts/${accountId}/cfd_tunnel?is_deleted=false&per_page=100`, token: resolved.token })
      const list = Array.isArray(tunnels) ? tunnels : []
      /** @type {Array<Record<string, unknown>>} */
      const normalised = []
      for (const tunnel of list.slice(0, MAX_TUNNELS)) {
        if (tunnel === null || typeof tunnel !== 'object') continue
        const record = /** @type {Record<string, unknown>} */ (tunnel)
        normalised.push({ id: String(record.id ?? ''), name: String(record.name ?? ''), status: String(record.status ?? '') })
      }
      const wantedName = tunnelNameFor(input, hostname)
      const reusable = pickTunnel(normalised, { tunnelId: util.safeString(input.tunnelId), tunnelName: wantedName })
      /** @type {string[]} */
      const steps = []
      let tunnelId
      let tunnelName
      if (reusable !== undefined) {
        tunnelId = reusable.id
        tunnelName = reusable.name
        steps.push(`复用隧道 ${tunnelName}（${tunnelId}）`)
      } else {
        const created = await mustApi({
          method: 'POST',
          path: `/accounts/${accountId}/cfd_tunnel`,
          token: resolved.token,
          body: { name: wantedName, config_src: 'cloudflare' },
        })
        const record = created !== null && typeof created === 'object' ? /** @type {Record<string, unknown>} */ (created) : {}
        tunnelId = String(record.id ?? '')
        tunnelName = String(record.name ?? wantedName)
        if (tunnelId.length === 0) throw errors.notReady('Cloudflare 未返回隧道 id', { hint: '重试一次；若持续失败请到后台确认账号权限' })
        steps.push(`创建隧道 ${tunnelName}（${tunnelId}）`)
      }

      const previous = await existingIngress(zoneId, reusable === undefined ? undefined : { id: tunnelId }, resolved.token)
      /** @type {Array<{ hostname?: string, service: string }>} */
      const ingress = []
      if (Array.isArray(previous)) {
        for (const rule of previous) {
          if (typeof rule.service !== 'string') continue
          if (typeof rule.hostname === 'string' && rule.hostname === hostname) continue
          if (typeof rule.hostname !== 'string') continue
          ingress.push({ hostname: rule.hostname, service: rule.service })
        }
      }
      ingress.push({ hostname, service: `http://127.0.0.1:${port}` })
      ingress.push({ service: CATCH_ALL_SERVICE })
      await mustApi({
        method: 'PUT',
        path: `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`,
        token: resolved.token,
        body: { config: { ingress } },
      })
      steps.push(`写入 ${ingress.length} 条 ingress 规则（目标 http://127.0.0.1:${port}）`)

      const existing = await findDnsRecord(zoneId, hostname, resolved.token)
      const content = `${tunnelId}.${TUNNEL_TARGET_SUFFIX}`
      if (existing === null) {
        await mustApi({
          method: 'POST',
          path: `/zones/${zoneId}/dns_records`,
          token: resolved.token,
          body: { type: 'CNAME', name: hostname, content, proxied: true, ttl: 1 },
        })
        steps.push(`创建 CNAME ${hostname} → ${content}`)
      } else {
        await mustApi({
          method: 'PATCH',
          path: `/zones/${zoneId}/dns_records/${existing.id}`,
          token: resolved.token,
          body: { type: 'CNAME', name: hostname, content, proxied: true, ttl: 1 },
        })
        steps.push(`覆盖 DNS ${existing.id}：${existing.content} → ${content}`)
      }

      const tokenResult = await mustApi({ path: `/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`, token: resolved.token })
      const connectorToken = typeof tokenResult === 'string' ? tokenResult : ''
      if (connectorToken.length === 0) throw errors.notReady('Cloudflare 未返回连接器令牌', { hint: '隧道已创建；请到后台复制 token，或重试本操作' })

      await core.storage.audit({
        op: 'remote.apply',
        target: `${hostname} -> ${tunnelName}`,
        result: 'ok',
        detail: `zone=${zoneId} tunnel=${tunnelId} ingress=${String(ingress.length)} port=${String(port)}`,
      })
      cache.clear()
      const snippets = connectorSnippets({ token: connectorToken, label: hostname })
      return {
        available: true,
        ok: true,
        accountId,
        zoneId,
        hostname,
        tunnelId,
        tunnelName,
        targetPort: port,
        ingress,
        publicUrl: `https://${hostname}/`,
        connector: { token: connectorToken, ...snippets },
        steps,
        nextSteps: [
          `把连接器令牌交给 cloudflared（命令或 systemd 单元见下），或写入你的部署脚本`,
          '连接器启动后回到本页点击「验证公网地址」',
          '在 DSH 的 Remote connection 里把 publicUrl 设成本次建立的域名；来源信任由宿主的 --trusted-host / publicUrl 决定，旧 config.allowedOrigins 不再参与判定',
        ],
        generatedAt: new Date().toISOString(),
      }
    })
  }

  /**
   * Re-read the connector token for an existing tunnel without changing anything.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function connectorMethod(params) {
    const input = util.paramsObject(params)
    const resolved = await resolveToken()
    if (resolved === null) return { available: false, reason: '未配置 Cloudflare API 令牌', hint: `保存令牌或导出 ${TOKEN_ENV}` }
    const accountId = util.strParam(input, 'accountId', { max: 64 })
    const tunnelId = util.strParam(input, 'tunnelId', { max: 64 })
    const tokenResult = await mustApi({ path: `/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`, token: resolved.token })
    const connectorToken = typeof tokenResult === 'string' ? tokenResult : ''
    if (connectorToken.length === 0) throw errors.notReady('Cloudflare 未返回连接器令牌')
    const hostname = util.safeString(input.hostname, tunnelId)
    return { available: true, tunnelId, connector: { token: connectorToken, ...connectorSnippets({ token: connectorToken, label: hostname }) } }
  }

  /**
   * One HTTPS request to the public hostname. 200/401/302 prove the tunnel path
   * carries traffic; anything else names what answered instead.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function verifyMethod(params) {
    const input = util.paramsObject(params)
    const hostname = util.strParam(input, 'hostname', { max: HOSTNAME_MAX }).trim().toLowerCase()
    if (!isDnsHostname(hostname)) throw errors.badRequest('hostname 不是合法的裸域名')
    const url = `https://${hostname}/`
    let response
    try {
      response = await getJson(url, { proxy: proxyOption(), timeoutMs: 15_000, maxBytes: 32 * 1024 })
    } catch (error) {
      return {
        available: true,
        reachable: false,
        url,
        reason: util.redact(`请求失败：${String(error?.message ?? error)}`, 200),
        hint: '确认连接器已启动、DNS 已生效（CNAME 指向 <tunnel>.cfargotunnel.com 且橙云）',
        expected: [200, 401, 302],
      }
    }
    const accepted = response.status === 200 || response.status === 401 || response.status === 302
    const server = typeof response.headers.server === 'string' ? util.redact(response.headers.server, 60) : null
    return {
      available: true,
      reachable: accepted,
      url,
      status: response.status,
      cfRay: typeof response.headers['cf-ray'] === 'string' ? util.redact(response.headers['cf-ray'], 80) : null,
      server,
      durationMs: response.durationMs,
      expected: [200, 401, 302],
      hint: accepted
        ? response.status === 401
          ? '隧道通了：401 是 DSH 自己的鉴权在生效，用浏览器带 token 打开即可'
          : null
        : '状态不在期望集合内：检查 DNS 是否橙云、连接器是否在线、目标端口是否正确',
    }
  }

  /**
   * The listener's port when the host exposes webServer, else null. Used as the
   * default tunnel target so the common case needs no typing.
   * @returns {Promise<number | null>}
   */
  async function listenerPortNumber() {
    try {
      const server = core.ctx.get('webServer')
      if (server !== null && server !== undefined && typeof server.port === 'number' && server.port >= PORT_MIN) return server.port
    } catch {
      return null
    }
    return null
  }

  /**
   * Tunnel names must be unique per account and DNS-safe. An explicit name wins;
   * the default is derived from the hostname.
   * @param {Record<string, unknown>} input
   * @param {string} hostname
   * @returns {string}
   */
  function tunnelNameFor(input, hostname) {
    const explicit = util.safeString(input.tunnelName, '').trim()
    if (explicit.length > 0) {
      if (!/^[a-z0-9][a-z0-9-]{0,58}[a-z0-9]$/.test(explicit)) throw errors.badRequest('tunnelName 只能是小写字母、数字与连字符，且不超过 60 字符')
      return explicit
    }
    const derived = `dsh-${hostname.replace(/[^a-z0-9]+/g, '-')}`.replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, TUNNEL_NAME_MAX)
    return derived.length > 0 ? derived : 'dsh-remote'
  }

  /**
   * The account a zone belongs to: creating a tunnel needs the account, not the
   * zone, so read it from the zone document.
   * @param {string} zoneId
   * @param {string} token
   * @returns {Promise<string>}
   */
  async function accountOfZone(zoneId, token) {
    const zone = await mustApi({ path: `/zones/${zoneId}`, token })
    const record = zone !== null && typeof zone === 'object' ? /** @type {Record<string, unknown>} */ (zone) : {}
    const account = record.account !== null && typeof record.account === 'object' ? /** @type {Record<string, unknown>} */ (record.account) : null
    const accountId = account === null ? '' : String(account.id ?? '')
    if (accountId.length === 0) throw errors.notReady('无法从 zone 读取账号', { hint: '检查令牌是否有 Zone:Read 权限' })
    return accountId
  }

  /**
   * Current ingress rules of a tunnel, or [] when it has none yet. A tunnel that
   * does not exist returns [] rather than failing the read.
   * @param {string} zoneId kept for symmetry with the API path (account comes from zone)
   * @param {{ id: string } | undefined} tunnel
   * @param {string} token
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async function existingIngress(zoneId, tunnel, token) {
    if (tunnel === undefined) return []
    try {
      const accountId = await accountOfZone(zoneId, token)
      const config = await mustApi({ path: `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/configurations`, token })
      const record = config !== null && typeof config === 'object' ? /** @type {Record<string, unknown>} */ (config) : {}
      const ingress = record.config !== null && typeof record.config === 'object' ? /** @type {Record<string, unknown>} */ (record.config).ingress : null
      return Array.isArray(ingress) ? ingress.filter((rule) => rule !== null && typeof rule === 'object') : []
    } catch {
      // A tunnel without a configuration is a normal state; a read failure must
      // not stop the plan, the write replaces the configuration anyway.
      return []
    }
  }

  /**
   * The DNS record for one hostname, or null. Reads only the exact name.
   * @param {string} zoneId
   * @param {string} hostname
   * @param {string} token
   * @returns {Promise<{ id: string, type: string, content: string, proxied: boolean } | null>}
   */
  async function findDnsRecord(zoneId, hostname, token) {
    const result = await mustApi({ path: `/zones/${zoneId}/dns_records?name=${encodeURIComponent(hostname)}&per_page=1`, token })
    const list = Array.isArray(result) ? result : []
    const first = list[0]
    if (first === null || typeof first !== 'object') return null
    const record = /** @type {Record<string, unknown>} */ (first)
    return {
      id: String(record.id ?? ''),
      type: String(record.type ?? ''),
      content: String(record.content ?? ''),
      proxied: record.proxied === true,
    }
  }

  return {
    id: MODULE_ID,
    title: 'nav.remote',
    order: MODULE_ORDER,
    requires: [],
    async init() {},
    probe: () => ({ state: 'FULL', detail: '' }),
    methods: {
      /** Compact local facts for the Overview page; no network request. */
      'remote.summary': async () => {
        const status = await statusMethod()
        return {
          available: status.available,
          tokenConfigured: status.token.configured === true,
          tokenSource: status.token.source,
          target: status.target,
          advertisedUrl: status.advertisedUrl,
          loopbackListener: status.loopbackListener === true,
        }
      },
      /** Local facts only: listener, advertised URL, token availability, proxy. */
      'remote.status': () => statusMethod(),
      /** Store a Cloudflare API token (never echoed back). */
      'remote.setToken': (params) => setTokenMethod(params),
      /** Remove the stored token; the environment fallback still applies. */
      'remote.clearToken': () => clearTokenMethod(),
      /** Token check plus the zones it can edit, with their accounts. */
      'remote.zones': (params) => zonesMethod(params),
      /** Named tunnels of one account. */
      'remote.tunnels': (params) => tunnelsMethod(params),
      /** Compute the exact steps for one hostname; writes nothing. */
      'remote.preview': (params) => previewMethod(params),
      /** Create/reuse the tunnel, write ingress and DNS, return the connector. */
      'remote.apply': (params) => applyMethod(params),
      /** Re-read a tunnel's connector token. */
      'remote.connector': (params) => connectorMethod(params),
      /** One HTTPS request to the public hostname. */
      'remote.verify': (params) => verifyMethod(params),
    },
  }
}

export default createModule
