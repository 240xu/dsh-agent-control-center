/**
 * M · Subscription quotas — the rolling windows and balances a plan reports
 * about itself.
 *
 * The Usage page already counts tokens from recorded model calls. That tells you
 * what you *used*, not what the plan *allows*: coding subscriptions meter
 * themselves on rolling windows and pay-as-you-go platforms hold a balance, and
 * the only way to show the real number is to ask the provider.
 *
 * Peer plugins do exactly this, and their endpoint knowledge is what
 * `lib/core/quota.js` encodes (thirteen providers; each catalog entry names where
 * it came from). What this module adds is the plugin's own discipline:
 * - nothing happens until the user configures a provider (`quotaProviders`),
 *   so an unconfigured install stays fully offline;
 * - the credential comes from the provider's own login file or an API key and
 *   never leaves this process except in the request header;
 * - the answer is cached (`quotaCacheSeconds`, default 300 s) and negative-cached
 *   on 429/5xx honouring `Retry-After`, so a dashboard tick cannot hammer an
 *   endpoint the first-party client also uses;
 * - failures become a stable code plus a hint (`unauthenticated`, `rate_limited`,
 *   `not_found`, `provider_error`, `invalid_response`, `unreachable`), never an
 *   estimate.
 *
 * @module dsh-agent-control-center/modules/quota
 */
import {
  CATALOG,
  DEFAULT_BASE_URLS,
  classifyFailure,
  collectOpenDesign,
  isLoopbackUrl,
  normalizeBaseUrl,
  requestFor,
  resolveCredential,
} from '../core/quota.js'
import { getJson, parseJsonBody } from '../core/quota-http.js'

const MODULE_ID = 'quota'
const MODULE_ORDER = 55

/** A dashboard tick must not turn into a request storm. */
const DEFAULT_CACHE_SECONDS = 300
/** Negative cache ceiling; `Retry-After` can shorten but never extend it. */
const MAX_NEGATIVE_SECONDS = 300
/** Providers probed at once; more than this queues instead of opening a socket storm. */
const MAX_CONCURRENT_PROBES = 4

/**
 * Normalize one provider entry from configuration. Rejected entries are
 * reported, not dropped silently: a typo must be visible.
 * @param {unknown} entry
 * @param {number} index
 * @returns {{ ok: true, provider: Record<string, any> } | { ok: false, id: string, detail: string }}
 */
function normalizeProvider(entry, index) {
  const id = entry !== null && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== ''
    ? entry.id
    : `provider-${index + 1}`
  if (entry === null || typeof entry !== 'object') return { ok: false, id, detail: '配置项不是对象' }
  const spec = CATALOG[entry.flavor]
  if (spec === undefined) {
    return { ok: false, id, detail: `未知提供方类型："${String(entry.flavor)}"（支持 ${Object.keys(CATALOG).join(' / ')}）` }
  }
  if (entry.enabled === false) return { ok: false, id, detail: '' }
  return {
    ok: true,
    provider: {
      id,
      flavor: entry.flavor,
      spec,
      label: typeof entry.label === 'string' && entry.label !== '' ? entry.label : spec.label,
      baseUrl: normalizeBaseUrl(typeof entry.baseUrl === 'string' && entry.baseUrl !== '' ? entry.baseUrl : DEFAULT_BASE_URLS[entry.flavor]),
      credentialFile: typeof entry.credentialsPath === 'string' && entry.credentialsPath !== '' ? entry.credentialsPath : null,
      inlineKey: typeof entry.apiKey === 'string' && entry.apiKey !== '' ? entry.apiKey : null,
      apiKeyEnv: typeof entry.apiKeyEnv === 'string' && entry.apiKeyEnv !== '' ? entry.apiKeyEnv : null,
      organization: typeof entry.organization === 'string' ? entry.organization : undefined,
      project: typeof entry.project === 'string' && entry.project !== ''
        ? entry.project
        : (entry.flavor === 'gemini-code-assist' ? (process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT_ID ?? undefined) : undefined),
    },
  }
}

/** @param {unknown} configured @returns {{ providers: Array<Record<string, any>>, problems: Array<{ id: string, detail: string }> }} */
function providersFromConfig(configured) {
  const providers = []
  const problems = []
  const seen = new Set()
  if (!Array.isArray(configured)) return { providers, problems }
  configured.forEach((entry, index) => {
    const result = normalizeProvider(entry, index)
    if (result.ok !== true) {
      if (result.detail !== '') problems.push({ id: result.id, detail: result.detail })
      return
    }
    if (seen.has(result.provider.id)) {
      problems.push({ id: result.provider.id, detail: 'id 重复，已跳过' })
      return
    }
    seen.add(result.provider.id)
    providers.push(result.provider)
  })
  return { providers, problems }
}

/**
 * Probe one provider. Returns windows, a balance, or a failure record — never the
 * credential and never the provider's raw body.
 * @param {{ provider: Record<string, any>, nowMs: number, proxy: { http?: string, https?: string } | null }} input
 * @returns {Promise<Record<string, unknown>>}
 */
async function probeProvider(input) {
  const provider = input.provider
  const spec = provider.spec
  const base = {
    id: provider.id,
    label: provider.label,
    flavor: provider.flavor,
    kind: spec.kind,
    source: spec.source,
    windows: [],
    balance: null,
    plan: null,
    fetchedAt: null,
  }
  const credential = spec.noAuth === true
    ? { ok: true, credential: { token: '' } }
    : await resolveCredential(spec, {
        apiKey: provider.inlineKey,
        apiKeyEnv: provider.apiKeyEnv,
        credentialsPath: provider.credentialFile,
      })
  if (credential.ok !== true) {
    return { ...base, status: credential.code, detail: credential.detail, credentialConfigured: false }
  }
  if (spec.composite === true && normalizeBaseUrl(provider.baseUrl) === normalizeBaseUrl(provider.baseUrl) && spec.url !== undefined) {
    // Composite flavours fetch several documents through their own flow.
    const collected = await collectOpenDesign({
      baseUrl: provider.baseUrl,
      get: async (url) => {
        let answer
        try {
          answer = await getJson(url, {
            // A loopback daemon must never be routed through an egress proxy.
            proxy: isLoopbackUrl(url) ? null : input.proxy,
            timeoutMs: 8000,
            maxBytes: 256 * 1024,
          })
        } catch (error) {
          return { ok: false, code: error?.code === 'too_large' ? 'invalid_response' : 'unreachable', detail: `${String(error?.message ?? error).slice(0, 120)}（${url}）` }
        }
        if (answer.status !== 200) {
          const failure = classifyFailure(answer.status, answer.headers)
          return { ok: false, code: failure.code, detail: `${failure.detail}（${url}）` }
        }
        const parsed = parseJsonBody(answer.body)
        return parsed.ok === true ? { ok: true, value: parsed.value } : { ok: false, code: parsed.code, detail: parsed.detail }
      },
    })
    if (collected.ok !== true) {
      return { ...base, status: collected.code, detail: collected.detail, credentialConfigured: false }
    }
    const normalized = spec.parse(collected.payload, { nowMs: input.nowMs })
    if (normalized.ok !== true) {
      return { ...base, status: normalized.code, detail: normalized.detail, credentialConfigured: false }
    }
    return {
      ...base,
      status: 'ok',
      plan: typeof normalized.plan === 'string' && normalized.plan !== '' ? normalized.plan : null,
      windows: Array.isArray(normalized.windows) ? normalized.windows : [],
      balance: normalized.balance ?? null,
      notes: Array.isArray(normalized.notes) ? normalized.notes : [],
      endpoint: String(collected.payload.endpoint ?? spec.url(provider.baseUrl)),
      credentialConfigured: false,
      fetchedAt: new Date(input.nowMs).toISOString(),
    }
  }
  const request = requestFor(spec, provider, credential.credential)
  let response
  try {
    response = await getJson(request.url, {
      headers: request.headers,
      method: request.method,
      body: request.body,
      proxy: input.proxy,
    })
  } catch (error) {
    return {
      ...base,
      status: error?.code === 'too_large' ? 'invalid_response' : 'unreachable',
      detail: `${String(error?.message ?? error).slice(0, 160)}（端点 ${request.url}）`,
      credentialConfigured: true,
    }
  }
  if (response.status !== 200) {
    const failure = classifyFailure(response.status, response.headers)
    return {
      ...base,
      status: failure.code,
      detail: `${failure.detail}（端点 ${request.url}）`,
      retryAfterSeconds: failure.retryAfterSeconds ?? null,
      credentialConfigured: true,
    }
  }
  const parsedBody = parseJsonBody(response.body)
  if (parsedBody.ok !== true) {
    return { ...base, status: parsedBody.code, detail: parsedBody.detail, credentialConfigured: true }
  }
  const normalized = spec.parse(parsedBody.value, { nowMs: input.nowMs })
  if (normalized.ok !== true) {
    return { ...base, status: normalized.code, detail: normalized.detail, credentialConfigured: true }
  }
  return {
    ...base,
    status: 'ok',
    plan: typeof normalized.plan === 'string' && normalized.plan !== '' ? normalized.plan : null,
    windows: Array.isArray(normalized.windows) ? normalized.windows : [],
    balance: normalized.balance ?? null,
    notes: Array.isArray(normalized.notes) ? normalized.notes : [],
    endpoint: request.url,
    credentialConfigured: true,
    durationMs: response.durationMs,
    fetchedAt: new Date(input.nowMs).toISOString(),
  }
}

/**
 * Run `worker` over `items` with at most `limit` in flight, preserving order.
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} worker
 * @returns {Promise<R[]>}
 */
async function mapWithLimit(items, limit, worker) {
  /** @type {R[]} */
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index])
    }
  })
  await Promise.all(runners)
  return results
}

/**
 * @param {{ core: import('../core/index.js').Core }} options
 */
function createModule(core) {
  /** Cache keys are id + the fields that change the answer, so an edit applies at once. */
  /** @param {Record<string, any>} provider @returns {string} */
  function cacheKey(provider) {
    return `${provider.id}|${provider.baseUrl}|${provider.credentialFile ?? ''}|${provider.apiKeyEnv ?? ''}|${provider.project ?? ''}`
  }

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
    if (typeof configured !== 'string' || configured === '') return null
    return { http: configured, https: configured }
  }

  /**
   * @param {Record<string, any>} provider
   * @param {{ force?: boolean }} [options]
   * @returns {Promise<Record<string, unknown>>}
   */
  async function probeCached(provider, options = {}) {
    const nowMs = Date.now()
    const ttlMs = cacheSeconds() * 1000
    const key = cacheKey(provider)
    const hit = cache.get(key)
    if (options.force !== true && hit !== undefined && nowMs - hit.at < ttlMs) {
      return { ...hit.value, cached: true, cacheAgeMs: nowMs - hit.at }
    }
    const blocked = negative.get(key)
    if (options.force !== true && blocked !== undefined && nowMs < blocked.until) {
      return { ...blocked.value, cached: true, negativeCacheMs: blocked.until - nowMs }
    }
    const running = inFlight.get(key)
    if (running !== undefined && options.force !== true) return { ...await running, cached: true }
    const work = (async () => {
      const value = await probeProvider({ provider, nowMs: Date.now(), proxy: proxyConfig() })
      if (value.status === 'ok') {
        cache.set(key, { at: Date.now(), value })
      } else {
        const retrySeconds = Math.min(
          typeof value.retryAfterSeconds === 'number' ? value.retryAfterSeconds : MAX_NEGATIVE_SECONDS,
          MAX_NEGATIVE_SECONDS,
        )
        if (retrySeconds > 0) negative.set(key, { until: Date.now() + retrySeconds * 1000, value })
      }
      return value
    })()
    inFlight.set(key, work)
    try {
      return await work
    } finally {
      inFlight.delete(key)
    }
  }

  /** @param {{ force?: boolean, providerId?: string }} [params] @returns {Promise<Record<string, unknown>>} */
  async function listMethod(params = {}) {
    const { providers, problems } = providersFromConfig(core.config?.quotaProviders)
    if (providers.length === 0) {
      return {
        available: false,
        configured: 0,
        reason: '还没有配置任何额度提供方：在插件配置里添加 quotaProviders 后，这里会显示各家套餐的滚动窗口或账户余额',
        hint: `支持的 flavor：${Object.keys(CATALOG).join(' / ')}；不配置时插件不会发出任何网络请求`,
        providers: [],
        problems,
        cacheSeconds: cacheSeconds(),
        generatedAt: new Date().toISOString(),
      }
    }
    const wanted = typeof params.providerId === 'string' && params.providerId !== ''
      ? providers.filter((provider) => provider.id === params.providerId)
      : providers
    const results = await mapWithLimit(wanted, MAX_CONCURRENT_PROBES, (provider) => probeCached(provider, { force: params.force === true }))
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
      note: '这是提供方自己报的额度，与上面的本地 token 台账互相独立：一个是"用掉多少"，一个是"还允许多少"',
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
      /** Every configured provider's windows and balances; `force:true` bypasses the cache. */
      'quota.list': (params) => listMethod(core.util.paramsObject(params)),
      /** Compact figures for the Overview page. */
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
      /** The supported flavours, for the page's configuration hint. */
      'quota.catalog': () => ({
        flavors: Object.entries(CATALOG).map(([flavor, spec]) => ({
          flavor,
          label: spec.label,
          kind: spec.kind,
          needsKey: spec.needsKey === true,
          loginFiles: (spec.files ?? []).map((entry) => entry.path),
          envs: spec.envs,
          source: spec.source,
          note: spec.note ?? null,
        })),
      }),
    },
  }
}

export default createModule
