/**
 * M · Subscription quotas — the hourly / weekly windows a coding subscription
 * reports about itself.
 *
 * The Usage page already counts tokens from recorded model calls. That tells
 * you what you *used*, not what the plan *allows*: Claude Max, ChatGPT/Codex
 * plans and the GLM Coding Plan each expose their own rolling window, and the
 * only way to show the real number is to ask the provider.
 *
 * Peer clients do exactly this, and their endpoint knowledge is what this
 * module encodes (`lib/core/quota.js` documents each response shape). What this
 * module adds is the plugin's own discipline:
 * - nothing happens until the user configures a provider (`quotaProviders`),
 *   so an unconfigured install stays fully offline;
 * - the credential is read from the peer client's own login file (or the
 *   configuration) and never leaves this process except in the request header;
 * - the answer is cached (`quotaCacheSeconds`, default 300 s) and negative-cached
 *   on 429/5xx respecting `Retry-After`, so a 2-second dashboard tick cannot
 *   hammer an endpoint the first-party client also uses;
 * - failures become a stable code plus a hint (`unauthenticated`,
 *   `rate_limited`, `not_found`, `unreachable`, …) — never an estimate.
 *
 * @module dsh-agent-control-center/modules/quota
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  QUOTA_FLAVORS,
  classifyFailure,
  credentialFromDocument,
  endpointOf,
  headersFor,
  normalizePayload,
} from '../core/quota.js'
import { getJson, parseJsonBody } from '../core/quota-http.js'

const MODULE_ID = 'quota'
const MODULE_ORDER = 55

/** Default credential locations used by the first-party clients themselves. */
const DEFAULT_CREDENTIAL_PATHS = Object.freeze({
  'anthropic-oauth': '~/.claude/.credentials.json',
  'codex-chatgpt': '~/.codex/auth.json',
})

/** A dashboard tick must not turn into a request storm. */
const DEFAULT_CACHE_SECONDS = 300
/** Negative cache ceiling; `Retry-After` can shorten but never extend it. */
const MAX_NEGATIVE_SECONDS = 300

/** @param {string} value @returns {string} */
function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2))
  return value
}

/**
 * The provider entries from plugin configuration, validated. Rejected entries
 * are reported rather than silently dropped: a typo must be visible.
 * @param {unknown} configured
 * @returns {{ providers: Array<Record<string, unknown>>, problems: Array<{ id: string, detail: string }> }}
 */
function providersFromConfig(configured) {
  const providers = []
  const problems = []
  if (!Array.isArray(configured)) return { providers, problems }
  const seen = new Set()
  for (const entry of configured) {
    if (entry === null || typeof entry !== 'object') {
      problems.push({ id: '(unknown)', detail: '配置项不是对象' })
      continue
    }
    const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : `provider-${providers.length + 1}`
    if (seen.has(id)) {
      problems.push({ id, detail: 'id 重复，已跳过' })
      continue
    }
    if (!QUOTA_FLAVORS.includes(entry.flavor)) {
      problems.push({ id, detail: `未知提供方类型："${String(entry.flavor)}"（支持 ${QUOTA_FLAVORS.join(' / ')}）` })
      continue
    }
    if (entry.enabled === false) continue
    seen.add(id)
    const credentialFile = typeof entry.credentialsPath === 'string' && entry.credentialsPath.length > 0
      ? expandHome(entry.credentialsPath)
      : (DEFAULT_CREDENTIAL_PATHS[entry.flavor] === undefined ? null : expandHome(DEFAULT_CREDENTIAL_PATHS[entry.flavor]))
    providers.push({
      id,
      flavor: entry.flavor,
      label: typeof entry.label === 'string' && entry.label.length > 0 ? entry.label : id,
      baseUrl: typeof entry.baseUrl === 'string' && entry.baseUrl.length > 0 ? entry.baseUrl : undefined,
      credentialFile,
      // Inline keys are supported for providers that have no login file; they
      // are never returned to the client (only a boolean "configured" flag is).
      inlineKey: typeof entry.apiKey === 'string' && entry.apiKey.length > 0 ? entry.apiKey : null,
      apiKeyEnv: typeof entry.apiKeyEnv === 'string' && entry.apiKeyEnv.length > 0 ? entry.apiKeyEnv : null,
      organization: typeof entry.organization === 'string' ? entry.organization : undefined,
      project: typeof entry.project === 'string' ? entry.project : undefined,
    })
  }
  return { providers, problems }
}

/**
 * @param {ReturnType<typeof providersFromConfig>['providers'][number]} provider
 * @returns {Promise<{ ok: true, credential: { token: string, accountId?: string } } | { ok: false, code: string, detail: string }>}
 */
async function resolveCredential(provider) {
  if (provider.inlineKey !== null) {
    if (provider.flavor === 'zai-coding-plan' || provider.flavor === 'api-key') return { ok: true, credential: { token: provider.inlineKey } }
    return { ok: true, credential: { token: provider.inlineKey } }
  }
  if (provider.apiKeyEnv !== null) {
    const value = process.env[provider.apiKeyEnv]
    if (typeof value !== 'string' || value.length === 0) {
      return { ok: false, code: 'unauthenticated', detail: `环境变量 ${provider.apiKeyEnv} 未设置` }
    }
    return { ok: true, credential: { token: value } }
  }
  if (provider.credentialFile === null) {
    return { ok: false, code: 'unauthenticated', detail: '没有可用的凭据来源：既没有登录文件，也没有配置 apiKey / apiKeyEnv' }
  }
  let raw
  try {
    raw = await readFile(provider.credentialFile, 'utf8')
  } catch (error) {
    const code = error?.code === 'ENOENT' ? 'unauthenticated' : 'invalid_credentials'
    const detail = error?.code === 'ENOENT'
      ? `找不到 ${provider.credentialFile}：先用对应的官方客户端登录`
      : `读取 ${provider.credentialFile} 失败（${String(error?.code ?? error)}）`
    return { ok: false, code, detail }
  }
  let document
  try {
    document = JSON.parse(raw)
  } catch {
    return { ok: false, code: 'invalid_credentials', detail: `${provider.credentialFile} 不是合法 JSON` }
  }
  const parsed = credentialFromDocument(provider.flavor, document)
  if (parsed.ok !== true) return parsed
  return { ok: true, credential: parsed.credential }
}

/** @param {unknown} value @returns {string | null} */
function safeString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * Probe one provider. Returns either windows or a failure record; never the
 * credential and never the provider's raw body.
 * @param {object} input
 * @param {ReturnType<typeof providersFromConfig>['providers'][number]} input.provider
 * @param {number} input.nowMs
 * @param {{ http?: string, https?: string } | null} input.proxy
 * @returns {Promise<Record<string, unknown>>}
 */
async function probeProvider(input) {
  const provider = input.provider
  const credential = await resolveCredential(provider)
  if (credential.ok !== true) {
    return {
      id: provider.id,
      label: provider.label,
      flavor: provider.flavor,
      status: credential.code,
      detail: credential.detail,
      credentialConfigured: provider.inlineKey !== null || provider.apiKeyEnv !== null || provider.credentialFile !== null,
      windows: [],
      plan: null,
      fetchedAt: null,
    }
  }
  const url = endpointOf(provider)
  let response
  try {
    response = await getJson(url, {
      headers: headersFor(provider, credential.credential),
      proxy: input.proxy,
    })
  } catch (error) {
    const code = error?.code === 'too_large' ? 'invalid_response' : 'unreachable'
    return {
      id: provider.id,
      label: provider.label,
      flavor: provider.flavor,
      status: code,
      detail: `${String(error?.message ?? error).slice(0, 160)}（端点 ${url}）`,
      credentialConfigured: true,
      windows: [],
      plan: null,
      fetchedAt: null,
    }
  }
  if (response.status !== 200) {
    const failure = classifyFailure(response.status, response.headers)
    return {
      id: provider.id,
      label: provider.label,
      flavor: provider.flavor,
      status: failure.code,
      detail: `${failure.detail}（端点 ${url}）`,
      retryAfterSeconds: failure.retryAfterSeconds ?? null,
      credentialConfigured: true,
      windows: [],
      plan: null,
      fetchedAt: null,
    }
  }
  const parsedBody = parseJsonBody(response.body)
  if (parsedBody.ok !== true) {
    return {
      id: provider.id,
      label: provider.label,
      flavor: provider.flavor,
      status: parsedBody.code,
      detail: parsedBody.detail,
      credentialConfigured: true,
      windows: [],
      plan: null,
      fetchedAt: null,
    }
  }
  const normalized = normalizePayload(provider.flavor, parsedBody.value, { nowMs: input.nowMs })
  if (normalized.ok !== true) {
    return {
      id: provider.id,
      label: provider.label,
      flavor: provider.flavor,
      status: normalized.code,
      detail: normalized.detail,
      credentialConfigured: true,
      windows: [],
      plan: null,
      fetchedAt: null,
    }
  }
  return {
    id: provider.id,
    label: provider.label,
    flavor: provider.flavor,
    status: 'ok',
    plan: safeString(normalized.plan),
    windows: normalized.windows,
    notes: normalized.notes,
    extraUsage: normalized.extraUsage ?? null,
    credits: normalized.credits ?? null,
    endpoint: url,
    credentialConfigured: true,
    durationMs: response.durationMs,
    fetchedAt: new Date(input.nowMs).toISOString(),
  }
}

/**
 * @param {object} options
 * @param {import('../core/index.js').Core} options.core
 */
function createModule(core) {
  /** @type {Map<string, { at: number, value: Record<string, unknown> }>} */
  const cache = new Map()
  /** @type {Map<string, Promise<Record<string, unknown>>>} */
  const inFlight = new Map()
  /** @type {Map<string, { until: number, value: Record<string, unknown> }>} */
  const negative = new Map()

  /** @returns {number} */
  function cacheSeconds() {
    const configured = core.config?.quotaCacheSeconds
    if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 0) return Math.min(configured, 3600)
    return DEFAULT_CACHE_SECONDS
  }

  /** @returns {{ http?: string, https?: string } | null} */
  function proxyConfig() {
    const configured = core.config?.quotaProxy
    if (typeof configured !== 'string' || configured.length === 0) return null
    return { http: configured, https: configured }
  }

  /**
   * @param {object} provider
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<Record<string, unknown>>}
   */
  async function probeCached(provider, options = {}) {
    const nowMs = Date.now()
    const ttlMs = cacheSeconds() * 1000
    const hit = cache.get(provider.id)
    if (options.force !== true && hit !== undefined && nowMs - hit.at < ttlMs) {
      return { ...hit.value, cached: true, cacheAgeMs: nowMs - hit.at }
    }
    const blocked = negative.get(provider.id)
    if (options.force !== true && blocked !== undefined && nowMs < blocked.until) {
      return { ...blocked.value, cached: true, negativeCacheMs: blocked.until - nowMs }
    }
    const running = inFlight.get(provider.id)
    if (running !== undefined && options.force !== true) return { ...await running, cached: true }
    const work = (async () => {
      const value = await probeProvider({ provider, nowMs: Date.now(), proxy: proxyConfig() })
      if (value.status === 'ok') {
        cache.set(provider.id, { at: Date.now(), value })
      } else {
        const retrySeconds = Math.min(
          typeof value.retryAfterSeconds === 'number' ? value.retryAfterSeconds : MAX_NEGATIVE_SECONDS,
          MAX_NEGATIVE_SECONDS,
        )
        if (retrySeconds > 0) negative.set(provider.id, { until: Date.now() + retrySeconds * 1000, value })
      }
      return value
    })()
    inFlight.set(provider.id, work)
    try {
      return await work
    } finally {
      inFlight.delete(provider.id)
    }
  }

  /**
   * @param {{ force?: boolean, providerId?: string }} [params]
   * @returns {Promise<Record<string, unknown>>}
   */
  async function listMethod(params = {}) {
    const { providers, problems } = providersFromConfig(core.config?.quotaProviders)
    if (providers.length === 0) {
      return {
        available: false,
        configured: 0,
        reason: '还没有配置任何额度提供方：在插件配置里添加 quotaProviders 后，这里会显示 Claude / Codex / GLM 套餐的滚动窗口',
        hint: '配置项见 docs/18-SUBSCRIPTION-QUOTAS.md；不配置时插件不会发出任何网络请求',
        providers: [],
        problems,
        cacheSeconds: cacheSeconds(),
        generatedAt: new Date().toISOString(),
      }
    }
    const wanted = typeof params.providerId === 'string' && params.providerId.length > 0
      ? providers.filter((provider) => provider.id === params.providerId)
      : providers
    const results = await Promise.all(wanted.map((provider) => probeCached(provider, { force: params.force === true })))
    const ok = results.filter((result) => result.status === 'ok').length
    return {
      available: true,
      configured: providers.length,
      ok,
      failed: results.length - ok,
      providers: results,
      problems,
      cacheSeconds: cacheSeconds(),
      proxyConfigured: proxyConfig() !== null,
      generatedAt: new Date().toISOString(),
      note: '这是提供方自己报的套餐窗口，与上面的本地 token 台账互相独立：一个是"用掉多少"，一个是"套餐还允许多少"',
    }
  }

  return {
    id: MODULE_ID,
    title: 'nav.quota',
    order: MODULE_ORDER,
    requires: [],
    async init() {},
    probe: () => {
      const configured = core.config?.quotaProviders
      // Unconfigured is the supported default: the module is idle, not degraded.
      if (!Array.isArray(configured) || configured.length === 0) return { state: 'FULL', detail: '' }
      return { state: 'FULL', detail: '' }
    },
    methods: {
      /** Normalized subscription windows; `force:true` bypasses the cache. */
      'quota.list': (params) => listMethod(core.util.paramsObject(params)),
      /** Compact figures for the Overview page: how many providers answered. */
      'quota.summary': async () => {
        const listed = await listMethod({})
        return {
          available: listed.available,
          configured: listed.configured ?? 0,
          ok: listed.ok ?? 0,
          failed: listed.failed ?? 0,
          cacheSeconds: listed.cacheSeconds,
          reason: listed.reason ?? null,
        }
      },
    },
  }
}

export default createModule
