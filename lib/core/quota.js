/**
 * Subscription-quota adapters: three undocumented provider surfaces, normalized
 * into one window model.
 *
 * The endpoints and their field names are copied from first-party clients and
 * maintained peer implementations, not from official documentation:
 * - Anthropic: `GET https://api.anthropic.com/api/oauth/usage` (the endpoint
 *   Claude Code's `/usage` uses; headers `Authorization: Bearer <OAuth token>`
 *   and `anthropic-beta: oauth-2025-04-20`). Buckets: `five_hour`, `seven_day`,
 *   `seven_day_opus`, `seven_day_sonnet`, `extra_usage`; each carries
 *   `utilization` (0–100) and `resets_at` (RFC3339). Any bucket may be null.
 * - OpenAI Codex: `GET {base}/wham/usage` when the base contains `/backend-api`
 *   (first-party base `https://chatgpt.com/backend-api/`), else
 *   `{base}/api/codex/usage`. Payload: `plan_type`, `rate_limit.primary_window`,
 *   `rate_limit.secondary_window`, `additional_rate_limits[]`; each window is
 *   `{used_percent, limit_window_seconds, reset_after_seconds, reset_at}`.
 * - Zhipu / Z.ai GLM Coding Plan: `GET /api/monitor/usage/quota/limit`
 *   (`open.bigmodel.cn` domestic, `api.z.ai` international). Payload:
 *   `data.limits[]` with `type`, `percentage`, `usage`, `currentValue`,
 *   `remaining`, `nextResetTime` (Unix ms) and a `unit`+`number` window code
 *   (`unit=3,number=5` → 5 h, `unit=6,number=1` → 1 week).
 *
 * Nothing here decides whether to call: the module owns configuration, caching
 * and degradation. This file is pure mapping so it can be tested without a
 * network.
 * @module dsh-agent-control-center/core/quota
 */

/** Accepted provider flavours. Anything else is a configuration error. */
export const QUOTA_FLAVORS = Object.freeze(['anthropic-oauth', 'codex-chatgpt', 'zai-coding-plan'])

/** First-party base URLs used when a provider entry names none. */
export const DEFAULT_BASE_URLS = Object.freeze({
  'anthropic-oauth': 'https://api.anthropic.com',
  'codex-chatgpt': 'https://chatgpt.com/backend-api/',
  'zai-coding-plan': 'https://open.bigmodel.cn',
})

const HOUR = 3600
const DAY = 24 * HOUR
const WEEK = 7 * DAY

/** Zhipu window code → seconds. Only the two documented codes are mapped. */
const ZAI_UNIT_SECONDS = Object.freeze({ 3: HOUR, 6: WEEK })

/**
 * The usage endpoint for a provider entry.
 * @param {{ flavor: string, baseUrl?: string }} provider
 * @returns {string}
 */
export function endpointOf(provider) {
  const base = (provider.baseUrl === undefined || provider.baseUrl === '' ? DEFAULT_BASE_URLS[provider.flavor] : provider.baseUrl).replace(/\/$/, '')
  if (provider.flavor === 'anthropic-oauth') return `${base}/api/oauth/usage`
  if (provider.flavor === 'codex-chatgpt') {
    // First-party clients switch path style on the base URL.
    return base.includes('/backend-api') ? `${base}/wham/usage` : `${base}/api/codex/usage`
  }
  return `${base}/api/monitor/usage/quota/limit`
}

/**
 * Request headers, including the credential. The token lives only in this
 * returned object; callers must never serialize it.
 * @param {{ flavor: string, userAgent?: string }} provider
 * @param {{ token: string, accountId?: string, organization?: string, project?: string }} credential
 * @returns {Record<string, string>}
 */
export function headersFor(provider, credential) {
  /** @type {Record<string, string>} */
  const headers = {
    Authorization: `Bearer ${credential.token}`,
    Accept: 'application/json',
    'User-Agent': provider.userAgent ?? 'dsh-agent-control-center/quota-probe',
  }
  if (provider.flavor === 'anthropic-oauth') {
    headers['anthropic-beta'] = 'oauth-2025-04-20'
    headers['anthropic-version'] = '2023-06-01'
  }
  if (provider.flavor === 'codex-chatgpt' && typeof credential.accountId === 'string' && credential.accountId.length > 0) {
    headers['ChatGPT-Account-Id'] = credential.accountId
  }
  if (provider.flavor === 'zai-coding-plan') {
    if (typeof credential.organization === 'string' && credential.organization.length > 0) headers['Bigmodel-Organization'] = credential.organization
    if (typeof credential.project === 'string' && credential.project.length > 0) headers['Bigmodel-Project'] = credential.project
  }
  return headers
}

/** @param {unknown} value @returns {number | null} */
function percentOrNull(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  return Math.max(0, Math.min(100, Math.round(number * 10) / 10))
}

/** @param {unknown} value @returns {number | null} */
function epochSecondsOrNull(value) {
  if (value === undefined || value === null) return null
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return null
  // Unix seconds are ~1e9, milliseconds ~1e12.
  return number >= 1e11 ? Math.round(number / 1000) : Math.round(number)
}

/**
 * Seconds left until a reset, when the provider only gave an absolute instant.
 * @param {number | null} epochSeconds
 * @param {number} nowMs
 * @returns {number | null}
 */
function secondsUntil(epochSeconds, nowMs) {
  if (epochSeconds === null) return null
  return Math.max(0, Math.round(epochSeconds - nowMs / 1000))
}

/**
 * One window row.
 * @param {object} input
 * @param {string} input.key
 * @param {string} input.label Plain fallback label (the client localizes by key).
 * @param {number | null} input.windowSeconds
 * @param {number | null} input.usedPercent
 * @param {number | null} [input.resetAtSeconds]
 * @param {number | null} [input.resetsInSeconds]
 * @param {number | null} [input.used]
 * @param {number | null} [input.limit]
 * @param {number | null} [input.remaining]
 * @returns {Record<string, unknown>}
 */
function windowRow(input) {
  return {
    key: input.key,
    label: input.label,
    windowSeconds: input.windowSeconds,
    usedPercent: input.usedPercent,
    resetAt: input.resetAtSeconds === undefined || input.resetAtSeconds === null ? null : new Date(input.resetAtSeconds * 1000).toISOString(),
    resetsInSeconds: input.resetsInSeconds === undefined ? null : input.resetsInSeconds,
    used: input.used ?? null,
    limit: input.limit ?? null,
    remaining: input.remaining ?? null,
  }
}

/**
 * Normalize one provider payload. Unknown shapes are reported, never guessed.
 * @param {string} flavor
 * @param {unknown} payload
 * @param {{ nowMs?: number }} [options]
 * @returns {{ ok: true, plan: string | null, windows: Array<Record<string, unknown>>, notes: string[] } | { ok: false, code: string, detail: string }}
 */
export function normalizePayload(flavor, payload, options = {}) {
  const nowMs = options.nowMs ?? Date.now()
  if (payload === null || typeof payload !== 'object') {
    return { ok: false, code: 'invalid_response', detail: '响应不是 JSON 对象' }
  }
  const notes = []
  if (flavor === 'anthropic-oauth') {
    /** @type {Array<Record<string, unknown>>} */
    const windows = []
    const buckets = [
      ['five_hour', '5 小时窗口', 5 * HOUR],
      ['seven_day', '7 天窗口', WEEK],
      ['seven_day_opus', '7 天窗口（Opus）', WEEK],
      ['seven_day_sonnet', '7 天窗口（Sonnet）', WEEK],
    ]
    for (const [key, label, windowSeconds] of buckets) {
      const bucket = payload[key]
      if (bucket === null || bucket === undefined) continue
      if (typeof bucket !== 'object') continue
      const usedPercent = percentOrNull(bucket.utilization)
      if (usedPercent === null) continue
      const resetAtSeconds = typeof bucket.resets_at === 'string' && bucket.resets_at.length > 0
        ? Math.round(Date.parse(bucket.resets_at) / 1000)
        : null
      windows.push(windowRow({
        key,
        label,
        windowSeconds,
        usedPercent,
        resetAtSeconds: Number.isFinite(resetAtSeconds) ? resetAtSeconds : null,
        resetsInSeconds: secondsUntil(Number.isFinite(resetAtSeconds) ? resetAtSeconds : null, nowMs),
      }))
    }
    const extra = payload.extra_usage
    let extraUsage = null
    if (extra !== null && typeof extra === 'object') {
      extraUsage = {
        enabled: extra.is_enabled === true,
        monthlyLimit: Number.isFinite(Number(extra.monthly_limit)) ? Number(extra.monthly_limit) : null,
        usedCredits: Number.isFinite(Number(extra.used_credits)) ? Number(extra.used_credits) : null,
        usedPercent: percentOrNull(extra.utilization),
      }
    }
    if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: '响应中没有任何窗口字段（five_hour / seven_day …）' }
    return { ok: true, plan: null, windows, notes, extraUsage }
  }
  if (flavor === 'codex-chatgpt') {
    const rateLimit = payload.rate_limit
    /** @type {Array<Record<string, unknown>>} */
    const windows = []
    const pushCodexWindow = (source, key, fallbackLabel) => {
      if (source === null || typeof source !== 'object') return
      const usedPercent = percentOrNull(source.used_percent)
      if (usedPercent === null) return
      const windowSeconds = Number.isFinite(Number(source.limit_window_seconds)) ? Number(source.limit_window_seconds) : null
      const resetAtSeconds = epochSecondsOrNull(source.reset_at)
      const resetsIn = Number.isFinite(Number(source.reset_after_seconds)) && Number(source.reset_after_seconds) >= 0
        ? Math.round(Number(source.reset_after_seconds))
        : secondsUntil(resetAtSeconds, nowMs)
      windows.push(windowRow({
        key,
        label: windowSeconds === null ? fallbackLabel : fallbackLabel,
        windowSeconds,
        usedPercent,
        resetAtSeconds,
        resetsInSeconds: resetsIn,
      }))
    }
    if (rateLimit !== null && typeof rateLimit === 'object') {
      pushCodexWindow(rateLimit.primary_window, 'primary', '主窗口')
      pushCodexWindow(rateLimit.secondary_window, 'secondary', '次窗口')
    }
    const additional = Array.isArray(payload.additional_rate_limits) ? payload.additional_rate_limits : []
    for (const extra of additional) {
      if (extra === null || typeof extra !== 'object') continue
      const name = typeof extra.limit_name === 'string' && extra.limit_name.length > 0 ? extra.limit_name : (typeof extra.metered_feature === 'string' ? extra.metered_feature : '额外额度')
      if (extra.rate_limit === null || typeof extra.rate_limit !== 'object') continue
      pushCodexWindow(extra.rate_limit.primary_window, `extra:${name}:primary`, `${name} 5 小时窗口`)
      pushCodexWindow(extra.rate_limit.secondary_window, `extra:${name}:secondary`, `${name} 周窗口`)
    }
    const plan = typeof payload.plan_type === 'string' ? payload.plan_type : null
    if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: '响应中没有 rate_limit 窗口字段' }
    const credits = payload.credits === undefined ? null : payload.credits
    return { ok: true, plan, windows, notes, credits: credits === null || typeof credits !== 'object' ? null : credits }
  }
  // zai-coding-plan
  const data = payload.data
  if (data === null || typeof data !== 'object') {
    const code = Number(payload.code)
    return { ok: false, code: Number.isFinite(code) && code !== 200 ? 'provider_error' : 'invalid_response', detail: `响应缺少 data（code=${String(payload.code ?? '')} msg=${String(payload.msg ?? '')}）` }
  }
  const limits = Array.isArray(data.limits) ? data.limits : []
  /** @type {Array<Record<string, unknown>>} */
  const windows = []
  for (const limit of limits) {
    if (limit === null || typeof limit !== 'object') continue
    const type = typeof limit.type === 'string' ? limit.type : ''
    if (type === 'TIME_LIMIT') continue // MCP tool call budget, not a token window
    const usedPercent = percentOrNull(limit.percentage)
    const unit = Number(limit.unit)
    const number = Number(limit.number)
    const windowSeconds = Number.isFinite(unit) && Number.isFinite(number) && ZAI_UNIT_SECONDS[unit] !== undefined
      ? ZAI_UNIT_SECONDS[unit] * number
      : null
    const resetMs = Number(limit.nextResetTime)
    const resetAtSeconds = Number.isFinite(resetMs) && resetMs > 0 ? Math.round(resetMs / 1000) : null
    const used = Number.isFinite(Number(limit.currentValue)) ? Number(limit.currentValue) : null
    const total = Number.isFinite(Number(limit.usage)) ? Number(limit.usage) : null
    const remaining = Number.isFinite(Number(limit.remaining)) ? Number(limit.remaining) : null
    if (usedPercent === null && used === null && total === null) continue
    const label = windowSeconds === null ? '额度窗口' : windowSeconds >= WEEK ? '每周窗口' : windowSeconds >= DAY ? `${Math.round(windowSeconds / DAY)} 天窗口` : `${Math.round(windowSeconds / HOUR)} 小时窗口`
    if (windowSeconds === null) notes.push('未知窗口编码：按重置时间排序展示')
    windows.push(windowRow({
      key: `${type || 'limit'}:${String(limit.unit ?? '')}:${String(limit.number ?? '')}`,
      label,
      windowSeconds,
      usedPercent,
      resetAtSeconds,
      resetsInSeconds: secondsUntil(resetAtSeconds, nowMs),
      used,
      limit: total,
      remaining,
    }))
  }
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: 'data.limits 中没有任何额度窗口' }
  const plan = typeof data.planName === 'string' ? data.planName : (typeof payload.plan === 'string' ? payload.plan : null)
  return { ok: true, plan, windows, notes }
}

/**
 * Read an access token out of a peer client's credential files. Only the token
 * and account id are returned; every other field stays on disk.
 * @param {string} flavor
 * @param {unknown} document
 * @returns {{ ok: true, credential: { token: string, accountId?: string } } | { ok: false, code: string, detail: string }}
 */
export function credentialFromDocument(flavor, document) {
  if (document === null || typeof document !== 'object') {
    return { ok: false, code: 'invalid_credentials', detail: '凭据文件不是 JSON 对象' }
  }
  if (flavor === 'anthropic-oauth') {
    const oauth = document.claudeAiOauth
    if (oauth === null || typeof oauth !== 'object' || typeof oauth.accessToken !== 'string' || oauth.accessToken.length === 0) {
      return { ok: false, code: 'unauthenticated', detail: '文件里没有 claudeAiOauth.accessToken（可能是 API key 模式）' }
    }
    return { ok: true, credential: { token: oauth.accessToken } }
  }
  if (flavor === 'codex-chatgpt') {
    const tokens = document.tokens
    if (tokens === null || typeof tokens !== 'object' || typeof tokens.access_token !== 'string' || tokens.access_token.length === 0) {
      return { ok: false, code: 'unauthenticated', detail: '文件里没有 tokens.access_token（可能只存了 API key）' }
    }
    const accountId = typeof tokens.account_id === 'string' ? tokens.account_id : (typeof document.account_id === 'string' ? document.account_id : undefined)
    return { ok: true, credential: { token: tokens.access_token, accountId } }
  }
  // zai keeps its key in the provider entry itself.
  return { ok: false, code: 'unauthenticated', detail: '该提供方使用配置里的 API key，不读取凭据文件' }
}

/**
 * Map a failed probe to a stable code plus a user-facing hint, never the body.
 * @param {number} status
 * @param {Record<string, string | string[]>} headers
 * @returns {{ code: string, detail: string, retryAfterSeconds?: number }}
 */
export function classifyFailure(status, headers = {}) {
  const retryHeader = headers['retry-after']
  const retryValue = Array.isArray(retryHeader) ? retryHeader[0] : retryHeader
  const retryAfterSeconds = Number.isFinite(Number(retryValue)) && Number(retryValue) > 0 ? Math.round(Number(retryValue)) : undefined
  if (status === 401 || status === 403) {
    return { code: 'unauthenticated', detail: `认证被拒绝（HTTP ${status}）：登录可能已过期，或该账号不支持这个端点`, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) }
  }
  if (status === 429) {
    return { code: 'rate_limited', detail: '被提供方限流（HTTP 429）', ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) }
  }
  if (status === 404) return { code: 'not_found', detail: '端点不存在（HTTP 404）：地址或接口版本可能变了' }
  if (status >= 500) return { code: 'provider_error', detail: `提供方服务错误（HTTP ${status}）` }
  return { code: 'request_failed', detail: `请求失败（HTTP ${status}）` }
}
