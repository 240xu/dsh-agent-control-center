/* ---------------------------------------------------------------------------
 * OpenDesign sign-in, implemented as the device-authorization protocol the
 * official CLI runs — no CLI, no daemon, one browser jump.
 *
 * Flow (verified against the CLI binary and a working third-party plugin):
 *
 *   POST /api/v1/cli/device-authorizations   → deviceId, deviceSecret, userCode,
 *                                              activationUrl, pollIntervalSeconds,
 *                                              expiresAt
 *   user opens activationUrl and approves    → the account's control key is minted
 *   POST /api/v1/cli/device-authorizations/{deviceId}/token { deviceSecret }
 *                                            → pending, or { user, controlKey, runtimeKey }
 *
 * The control key is account-scoped: it reads the plan, the wallet and the
 * Design Plan allowance windows, and it is the same credential `vela login`
 * stores. This module keeps `deviceSecret` in memory only — it never reaches a
 * caller, a log line, or the state document.
 * ------------------------------------------------------------------------- */

/** Control plane that mints and reads the keys. */
export const OPENDESIGN_CONTROL_BASE = 'https://amr-api.open-design.ai'
/** Reported to the control plane so its audit trail names a real client. */
const CLI_VERSION = '0.1.9'
/** A device authorization lives this long; the control plane reports its own `expiresAt`. */
const DEFAULT_LIFETIME_MS = 10 * 60_000
/** Bounded in-memory table: a user cannot start more concurrent sign-ins than this. */
const MAX_PENDING = 4
/** Never poll faster than this, whatever the control plane asks for. */
const MIN_POLL_SECONDS = 1

/**
 * @typedef {object} PendingAuthorization
 * @property {string} deviceId
 * @property {string} deviceSecret never leaves this process
 * @property {string} userCode shown to the user
 * @property {string} activationUrl opened in the browser
 * @property {number} intervalSeconds
 * @property {number} expiresAtMs
 */

/** @type {Map<string, PendingAuthorization>} */
const pending = new Map()

/**
 * The browser tab that opens a blank page is a window the user can read; the
 * activation URL is an opaque query string, so a placeholder code keeps the two
 * distinct in the UI.
 * @param {unknown} value
 * @returns {string}
 */
function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function positiveNumber(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

/** Drop entries whose authorization can no longer be approved. */
function prune() {
  const now = Date.now()
  for (const [id, entry] of pending) {
    if (entry.expiresAtMs <= now) pending.delete(id)
  }
  // Oldest first: the map is small and insertion-ordered.
  while (pending.size > MAX_PENDING) {
    const oldest = pending.keys().next().value
    if (oldest === undefined) break
    pending.delete(oldest)
  }
}

/**
 * One control-plane call through the injected fetcher. The fetcher answers
 * `{status, headers, body}` with the body still unparsed, so JSON decoding
 * happens here and a non-JSON answer reads as an absent value rather than a
 * thrown exception.
 * @param {(url: string, options?: Record<string, unknown>) => Promise<any>} get
 * @param {string} url
 * @param {{ method?: string, body?: unknown }} [options]
 * @returns {Promise<{ status: number, ok: boolean, value: any }>}
 */
async function call(get, url, options = {}) {
  const response = await get(url, {
    method: options.method ?? 'GET',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
  const status = Number(response?.status ?? 0)
  let value = null
  if (typeof response?.body === 'string' && response.body.trim().length > 0) {
    try {
      value = JSON.parse(response.body)
    } catch {
      value = null
    }
  }
  // The control plane answers 201 for a created authorization, so any 2xx is
  // a success; a 4xx/5xx keeps its status for the caller's state machine.
  return { status, ok: status >= 200 && status < 300, value }
}

/**
 * Start one device authorization.
 * @param {{ get: (url: string, options?: Record<string, unknown>) => Promise<any>, baseUrl?: string, host?: string }} input
 * @returns {Promise<{ ok: true, value: { userCode: string, activationUrl: string, intervalSeconds: number, expiresAt: string, expiresInSeconds: number } } | { ok: false, code: string, detail: string }>}
 */
export async function startAuthorization(input) {
  prune()
  const base = typeof input.baseUrl === 'string' && input.baseUrl !== '' ? input.baseUrl : OPENDESIGN_CONTROL_BASE
  const url = `${base.replace(/\/+$/, '')}/api/v1/cli/device-authorizations`
  let answer
  try {
    answer = await call(input.get, url, {
      method: 'POST',
      body: {
        cliVersion: CLI_VERSION,
        host: text(input.host) || 'dsh-agent-control-center',
        profile: 'prod',
      },
    })
  } catch (error) {
    return { ok: false, code: 'unreachable', detail: `无法连接 OpenDesign 控制面：${String(error?.message ?? error).slice(0, 120)}` }
  }
  if (answer.ok !== true) {
    return {
      ok: false,
      code: answer.status === 0 ? 'unreachable' : 'upstream',
      detail: `OpenDesign 控制面返回 ${answer.status || '未知状态'}（未创建授权）`,
    }
  }
  const body = answer.value
  const deviceId = text(body?.deviceId)
  const deviceSecret = text(body?.deviceSecret)
  const userCode = text(body?.userCode)
  const activationUrl = text(body?.activationUrl)
  if (deviceId === '' || deviceSecret === '' || activationUrl === '') {
    return { ok: false, code: 'invalid_response', detail: '控制面没有返回 deviceId / deviceSecret / activationUrl' }
  }
  const expiresAtMs = Number.isFinite(Date.parse(String(body?.expiresAt ?? '')))
    ? Date.parse(String(body.expiresAt))
    : Date.now() + DEFAULT_LIFETIME_MS
  const intervalSeconds = Math.max(MIN_POLL_SECONDS, positiveNumber(body?.pollIntervalSeconds) ?? 2)
  pending.set(deviceId, { deviceId, deviceSecret, userCode, activationUrl, intervalSeconds, expiresAtMs })
  return {
    ok: true,
    value: {
      // `deviceId` is public — it already appears in the activation URL — while
      // `deviceSecret` is the only part of the pair that must stay private.
      deviceId,
      userCode,
      activationUrl,
      intervalSeconds,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresInSeconds: Math.max(0, Math.round((expiresAtMs - Date.now()) / 1000)),
    },
  }
}

/**
 * Poll one pending authorization. Returns `pending` until the page approves it,
 * then the account's keys. `deviceSecret` is never echoed.
 * @param {{ get: (url: string, options?: Record<string, unknown>) => Promise<any>, baseUrl?: string, deviceId: string }} input
 * @returns {Promise<
 *   { ok: true, state: 'pending', intervalSeconds: number, expiresInSeconds: number } |
 *   { ok: true, state: 'authorized', controlKey: string, user: { email: string | null, name: string | null, id: string | null } } |
 *   { ok: false, code: string, detail: string }>}
 */
export async function pollAuthorization(input) {
  prune()
  const entry = pending.get(text(input.deviceId))
  if (entry === undefined) {
    return { ok: false, code: 'no_pending', detail: '授权已过期或未开始，请重新登录' }
  }
  const base = typeof input.baseUrl === 'string' && input.baseUrl !== '' ? input.baseUrl : OPENDESIGN_CONTROL_BASE
  const url = `${base.replace(/\/+$/, '')}/api/v1/cli/device-authorizations/${encodeURIComponent(entry.deviceId)}/token`
  let answer
  try {
    answer = await call(input.get, url, { method: 'POST', body: { deviceSecret: entry.deviceSecret } })
  } catch {
    // A hiccup on the way to the approval is not the sign-in failing.
    return { ok: true, state: 'pending', intervalSeconds: entry.intervalSeconds, expiresInSeconds: remaining(entry) }
  }
  const body = answer.value
  const controlKey = text(body?.controlKey)
  if (answer.ok === true && controlKey !== '') {
    pending.delete(entry.deviceId)
    const user = body?.user !== null && typeof body?.user === 'object' ? body.user : {}
    return {
      ok: true,
      state: 'authorized',
      controlKey,
      user: {
        email: text(user.email) || null,
        name: text(user.name) || null,
        id: text(user.id) || null,
      },
    }
  }
  const status = String(body?.status ?? '').toLowerCase()
  if (answer.status === 404 || ['expired', 'canceled', 'cancelled', 'denied', 'rejected'].includes(status)) {
    pending.delete(entry.deviceId)
    return { ok: false, code: 'authorization_ended', detail: `授权已结束（${status || 'not found'}），请重新开始` }
  }
  if (answer.status === 401) {
    pending.delete(entry.deviceId)
    return { ok: false, code: 'authorization_ended', detail: '授权码已失效，请重新开始' }
  }
  if (remaining(entry) <= 0) {
    pending.delete(entry.deviceId)
    return { ok: false, code: 'authorization_ended', detail: '授权码已超时，请重新开始' }
  }
  return { ok: true, state: 'pending', intervalSeconds: entry.intervalSeconds, expiresInSeconds: remaining(entry) }
}

/**
 * Seconds left before the code stops being approvable.
 * @param {PendingAuthorization} entry
 * @returns {number}
 */
function remaining(entry) {
  return Math.max(0, Math.round((entry.expiresAtMs - Date.now()) / 1000))
}

/**
 * Forget one authorization without contacting the control plane.
 * @param {string} deviceId
 * @returns {boolean}
 */
export function cancelAuthorization(deviceId) {
  return pending.delete(text(deviceId))
}

/** @returns {number} pending authorizations, for tests and diagnostics. */
export function pendingCount() {
  prune()
  return pending.size
}
