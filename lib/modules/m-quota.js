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
import path from 'node:path'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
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
import { badRequest, forbidden, unsupported } from '../core/errors.js'
import { OPENDESIGN_CONTROL_BASE, pendingCount, pollAuthorization, startAuthorization } from '../core/opendesign-auth.js'
import { getJson, parseJsonBody } from '../core/quota-http.js'
import {
  FINGERPRINTS,
  classifyProvider,
  parseProviderBlocks,
  readComposition,
  validRefName,
} from '../core/quota-detect.js'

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
      credentialRef: validRefName(entry.credentialRef),
      detected: entry.detected === true,
      detectSource: typeof entry.detectSource === 'string' ? entry.detectSource : null,
      detectDetail: typeof entry.detectDetail === 'string' ? entry.detectDetail : null,
      // A cloud OpenDesign entry may pin its workspace instead of discovering it.
      workspaceId: typeof entry.workspaceId === 'string' && entry.workspaceId !== '' ? entry.workspaceId : null,
      organization: typeof entry.organization === 'string' ? entry.organization : undefined,
      project: typeof entry.project === 'string' && entry.project !== ''
        ? entry.project
        : (entry.flavor === 'gemini-code-assist' ? (process.env.GOOGLE_CLOUD_PROJECT ?? process.env.GOOGLE_CLOUD_PROJECT_ID ?? undefined) : undefined),
    },
  }
}

/**
 * One hidden credential, resolved by the host's credentials service. The value
 * never leaves this closure and never reaches a response field.
 * @param {{ core: any }} input
 * @param {string} ref
 * @returns {Promise<{ ok: true, token: string } | { ok: false, detail: string }>}
 */
async function resolveRef(input, ref) {
  const credentials = (() => {
    try {
      return input.core.ctx.get('credentials')
    } catch {
      return undefined
    }
  })()
  if (credentials !== undefined && typeof credentials.resolve === 'function') {
    try {
      const resolved = await credentials.resolve(ref)
      const value = resolved?.value
      if (typeof value === 'string' && value.length > 0) return { ok: true, token: value }
    } catch {
      // Fall through to the environment: a ref may exist only there.
    }
  }
  const fromEnv = process.env[ref]
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return { ok: true, token: fromEnv }
  return { ok: false, detail: `凭据 ${ref} 未配置（model provider 引用了它，但宿主解析不到）` }
}

/** Default OpenDesign portal; the operator may point it elsewhere with OPEN_DESIGN_PORTAL. */
const DEFAULT_PORTAL = 'http://127.0.0.1:7457'

/**
 * Ask the local OpenDesign daemon whether it is up. One GET, no credential.
 * @param {string | null} override
 * @returns {Promise<string | null>} the portal base URL, or null when it does not answer
 */
async function probeDaemon(override) {
  const portal = typeof override === 'string' && override.length > 0 ? override : DEFAULT_PORTAL
  try {
    const probe = await getJson(`${portal}/api/mcp/install-info`, { proxy: null, timeoutMs: 3000, maxBytes: 64 * 1024 })
    return probe.status === 200 ? portal : null
  } catch {
    return null
  }
}

/**
 * Whether the deployment holds an OpenDesign control key. Only the host
 * `credentials` service is asked; this never reads a credential file.
 * @param {{ core: any }} input
 * @returns {Promise<boolean>}
 */
async function hasControlKey(input) {
  const credentials = (() => {
    try {
      return input.core.ctx.get('credentials')
    } catch {
      return undefined
    }
  })()
  if (typeof credentials?.resolve === 'function') {
    try {
      const resolved = await credentials.resolve('VELA_CONTROL_KEY')
      if (typeof resolved?.value === 'string' && resolved.value.length > 0) return true
    } catch {
      // A resolver failure means "unknown", and the daemon path still exists.
    }
  }
  const fromEnv = process.env.VELA_CONTROL_KEY
  return typeof fromEnv === 'string' && fromEnv.length > 0
}

/** Local login files the detector may adopt without configuration. */
const LOCAL_LOGINS = Object.freeze([
  { flavor: 'anthropic-oauth', label: 'Claude 订阅（检测到本地登录）', paths: ['~/.claude/.credentials.json', '~/.claude/credentials.json'] },
  { flavor: 'codex-chatgpt', label: 'ChatGPT / Codex 订阅（检测到本地登录）', paths: ['~/.codex/auth.json'] },
  { flavor: 'gemini-code-assist', label: 'Gemini Code Assist（检测到本地登录）', paths: ['~/.gemini/oauth_creds.json'] },
  { flavor: 'github-copilot', label: 'GitHub Copilot（检测到 gh 登录）', paths: ['~/.config/gh/hosts.yml'] },
  { flavor: 'command-code', label: 'Command Code（检测到本地登录）', paths: ['~/.commandcode/auth.json'] },
])

/**
 * Ask an unknown relay what it is. Returns the flavour whose endpoint answers
 * with the documented payload, or null. Each candidate is one GET; a refusal
 * (401/404) simply means "not this kind".
 * @param {{ baseUrl: string, token: string, proxy: any }} input
 * @returns {Promise<string | null>}
 */
async function fingerprintRelay(input) {
  const base = normalizeBaseUrl(input.baseUrl)
  for (const candidate of FINGERPRINTS) {
    let answer
    try {
      answer = await getJson(`${base}${candidate.path}`, {
        headers: { Authorization: `Bearer ${input.token}`, Accept: 'application/json' },
        proxy: isLoopbackUrl(base) ? null : input.proxy,
        timeoutMs: 5000,
        maxBytes: 128 * 1024,
      })
    } catch {
      continue
    }
    if (answer.status !== 200) continue
    const parsed = parseJsonBody(answer.body)
    if (parsed.ok !== true) continue
    if (candidate.looksRight(parsed.value)) return candidate.flavor
  }
  return null
}

/**
 * Discover providers the user already configured elsewhere.
 * @param {{ core: any }} input
 * @returns {Promise<{ providers: Array<Record<string, any>>, skipped: Array<{ name: string, reason: string }>, notes: string[], files: string[] }>}
 */
async function detectProviders(input) {
  /** @type {Array<Record<string, any>>} */
  const providers = []
  const skipped = []
  const notes = []
  const files = []

  // 0) The authoritative provider set: what the host actually routes today.
  // `llm.listProviders()` is the native answer, so a provider that exists only
  // in an old composition file (or only as a local login) is not adopted.
  const liveProviders = (() => {
    try {
      const llm = input.core.ctx.get('llm')
      const list = typeof llm?.listProviders === 'function' ? llm.listProviders() : null
      if (!Array.isArray(list)) return null
      return new Set(list.map((entry) => String(entry?.id ?? '')).filter((id) => id !== ''))
    } catch {
      return null
    }
  })()
  if (liveProviders === null) notes.push('宿主未提供 llm 服务，供应商按配置文件的声明判断')

  // 1) Model providers from the active profile composition.
  const editor = (() => {
    try {
      return input.core.ctx.get('configEditor')
    } catch {
      return undefined
    }
  })()
  const documentPath = typeof editor?.documentPath === 'string' ? editor.documentPath : null
  const profile = typeof process.env.DSH_PROFILE === 'string' && process.env.DSH_PROFILE !== '' ? process.env.DSH_PROFILE : 'web'
  if (documentPath !== null) files.push(documentPath)
  let composition
  try {
    composition = typeof readComposition === 'function'
      ? await readComposition({ dshHome: input.core.config.dshHome, profile, documentPath })
      : { files: [], text: '', errors: [] }
  } catch (error) {
    composition = { files: [], text: '', errors: [String(error?.message ?? error)] }
  }
  for (const file of composition.files ?? []) if (!files.includes(file)) files.push(file)
  for (const error of composition.errors ?? []) notes.push(error)
  /** Routes whose quota is served by the local daemon, keyed by flavour. */
  const daemonBacked = []
  for (const entry of parseProviderBlocks(composition.text)) {
    if (liveProviders !== null && !liveProviders.has(entry.name)) {
      skipped.push({ name: entry.name, reason: '宿主没有启用这个供应商（llm.listProviders 未列出）' })
      continue
    }
    const ref = validRefName(entry.apiKeyEnv)
    const classified = classifyProvider(entry)
    if ('skip' in classified) {
      skipped.push({ name: entry.name, reason: classified.skip })
      continue
    }
    if ('daemonFlavor' in classified) {
      // The provider route is real (the harness streams through it), but the
      // endpoint has no quota API of its own; the local daemon is its data
      // source. Collecting the names first means several routes that share one
      // daemon produce one card that names all of them.
      daemonBacked.push({
        name: entry.name,
        flavor: classified.daemonFlavor,
        cloudFlavor: classified.cloudFlavor ?? null,
        label: classified.label,
      })
      continue
    }
    if ('unknown' in classified) {
      if (ref === null) {
        skipped.push({ name: entry.name, reason: `${classified.unknown}${entry.hasInlineKey ? '（凭据内联，未读取）' : '（没有 apiKeyEnv 引用）'}` })
        continue
      }
      if (typeof entry.baseURL !== 'string' || entry.baseURL === '') {
        skipped.push({ name: entry.name, reason: classified.unknown })
        continue
      }
      const credential = await resolveRef(input, ref)
      if (credential.ok !== true) {
        skipped.push({ name: entry.name, reason: `${classified.unknown}；${credential.detail}` })
        continue
      }
      const flavor = await fingerprintRelay({ baseUrl: entry.baseURL, token: credential.token, proxy: input.proxy ?? null })
      if (flavor === null) {
        skipped.push({ name: entry.name, reason: `${classified.unknown}，且不像支持额度查询的中转站（试过 ${FINGERPRINTS.map((item) => item.path).join(' / ')}）` })
        continue
      }
      providers.push({
        id: `auto-${entry.name}`,
        flavor,
        label: `${CATALOG[flavor]?.label ?? flavor}（自动识别：${entry.name}）`,
        baseUrl: entry.baseURL.replace(/\/v1\/?$/, ''),
        credentialRef: ref,
        detected: true,
        detectSource: 'fingerprint',
        detectDetail: `${entry.name} 的响应与 ${flavor} 的接口一致`,
      })
      continue
    }
    if (ref === null) {
      skipped.push({ name: entry.name, reason: entry.hasInlineKey ? '凭据内联在配置里，插件不读取内联密钥' : '没有 apiKeyEnv 引用' })
      continue
    }
    providers.push({
      id: `auto-${entry.name}`,
      flavor: classified.flavor,
      label: `${classified.label ?? CATALOG[classified.flavor]?.label ?? entry.name}（自动发现）`,
      baseUrl: entry.baseURL === null ? null : entry.baseURL.replace(/\/v1\/?$/, ''),
      credentialRef: ref,
      detected: true,
      detectSource: 'model-provider',
      detectDetail: `model provider "${entry.name}"`,
    })
  }

  if (daemonBacked.length > 0) {
    const names = daemonBacked.map((entry) => entry.name)
    const label = daemonBacked[0].label
    const cloudFlavor = daemonBacked[0].cloudFlavor ?? null
    // A stored control key is enough on its own: the control plane answers the
    // plan, the wallet and the allowance windows, so no instance has to run.
    const keyPresent = cloudFlavor === null ? false : await hasControlKey(input)
    if (keyPresent) {
      providers.push({
        id: `auto-${cloudFlavor}`,
        flavor: cloudFlavor,
        label: `${label}（Vela 账户 · ${names.join(', ')}）`,
        baseUrl: DEFAULT_BASE_URLS[cloudFlavor] ?? null,
        credentialRef: 'VELA_CONTROL_KEY',
        detected: true,
        detectSource: 'model-provider-cloud',
        detectDetail: `control key stored → ${DEFAULT_BASE_URLS[cloudFlavor] ?? ''}`,
      })
    } else {
      const portal = await probeDaemon(input.portal ?? null)
      if (portal !== null) {
        providers.push({
          id: `auto-${daemonBacked[0].flavor}`,
          flavor: daemonBacked[0].flavor,
          label: `${label}（本机 daemon · ${names.join(', ')}）`,
          baseUrl: portal,
          credentialRef: null,
          detected: true,
          detectSource: 'model-provider-daemon',
          detectDetail: `${names.join(', ')} → ${portal}`,
        })
      } else {
        for (const name of names) {
          skipped.push({ name, reason: `${label}：未登录 Vela（没有 VELA_CONTROL_KEY），且本机 daemon 未运行（${DEFAULT_PORTAL}）` })
        }
      }
    }
  }

  // 2) Local logins already on disk (opt-in: a `gh` login is not a provider
  // this harness configured, and its plan does not fund these sessions).
  for (const login of input.core.config?.quotaDetectLocalLogins === true ? LOCAL_LOGINS : []) {
    let found = false
    for (const candidate of login.paths) {
      try {
        await access(candidate.startsWith('~') ? path.join(homedir(), candidate.slice(1)) : candidate)
        found = true
        break
      } catch {
        // Missing login: try the next candidate.
      }
    }
    if (!found) continue
    providers.push({
      id: `auto-${login.flavor}`,
      flavor: login.flavor,
      label: login.label,
      baseUrl: null,
      credentialRef: null,
      detected: true,
      detectSource: 'local-login',
      detectDetail: login.paths[0],
    })
  }

  // 3) A running local OpenDesign daemon (opt-in, read-only, no credential).
  if (input.core.config?.quotaDetectLocalDaemon === true) {
    const portal = await probeDaemon(process.env.OPEN_DESIGN_PORTAL ?? null)
    if (portal !== null) {
      providers.push({
        id: 'auto-opendesign',
        flavor: 'opendesign-vela',
        label: 'OpenDesign（检测到本机 daemon）',
        baseUrl: portal,
        credentialRef: null,
        detected: true,
        detectSource: 'local-daemon',
        detectDetail: portal,
      })
    }
  }

  return { providers, skipped, notes, files }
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
    detected: provider.detected === true,
    detectSource: provider.detectSource,
    credentialRef: provider.credentialRef ?? null,
    windows: [],
    balance: null,
    plan: null,
    fetchedAt: null,
  }
  const referenced = typeof provider.credentialRef === 'string' && provider.credentialRef.length > 0
    ? await resolveRef({ core: input.core }, provider.credentialRef)
    : null
  const credential = spec.noAuth === true
    ? { ok: true, credential: { token: '' } }
    : referenced !== null
      ? (referenced.ok === true ? { ok: true, credential: { token: referenced.token } } : { ok: false, code: 'unauthenticated', detail: referenced.detail })
      : await resolveCredential(spec, {
        apiKey: provider.inlineKey,
        apiKeyEnv: provider.apiKeyEnv,
        credentialsPath: provider.credentialFile,
        dshHome: input.core?.config?.dshHome,
      })
  if (credential.ok !== true) {
    return { ...base, status: credential.code, detail: credential.detail, credentialConfigured: false }
  }
  if (spec.composite === true) {
    // Composite flavours fetch several documents through their own flow.
    const collect = typeof spec.collect === 'function' ? spec.collect : collectOpenDesign
    const collected = await collect({
      baseUrl: provider.baseUrl,
      token: credential.credential.token,
      workspaceId: provider.workspaceId ?? null,
      get: async (url, options = {}) => {
        let answer
        try {
          answer = await getJson(url, {
            // A loopback daemon must never be routed through an egress proxy.
            proxy: isLoopbackUrl(url) ? null : input.proxy,
            headers: options.headers,
            method: options.method,
            body: options.body,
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
  /** Detected providers are cached with the same TTL: detection costs file reads and probes. */
  /** @type {{ at: number, value: Record<string, unknown> } | undefined} */
  let detectCache
  /** @type {Map<string, Promise<Record<string, unknown>>>} */
  const inFlight = new Map()
  /** @type {Map<string, { until: number, value: Record<string, unknown> }>} */
  const negative = new Map()

  /** The credential ref the sign-in writes; the same one `needsKey` reads. */
  const OPENDESIGN_REF = 'VELA_CONTROL_KEY'

  /**
   * One control-plane call, proxied like every other outbound request: the
   * control plane is public, so the deployment's proxy applies.
   * @param {string} url
   * @param {{ headers?: Record<string, string>, method?: string, body?: string }} [options]
   */
  function controlPlaneGet(url, options = {}) {
    return getJson(url, {
      proxy: isLoopbackUrl(url) ? null : proxyConfig(),
      headers: options.headers,
      method: options.method,
      body: options.body,
      timeoutMs: 10_000,
      maxBytes: 64 * 1024,
    })
  }

  /** @returns {any | undefined} the host's credentials service, when it exists */
  function credentialsService() {
    try {
      return core.ctx.get('credentials')
    } catch {
      return undefined
    }
  }

  /**
   * Persist the account's control key through the host's own credential store,
   * so the next `quota.list` resolves it like any other provider key.
   * @param {string} key
   * @returns {Promise<{ ok: true } | { ok: false, code: string, detail: string }>}
   */
  async function storeControlKey(key) {
    const credentials = credentialsService()
    if (typeof credentials?.set !== 'function') {
      return { ok: false, code: 'unsupported', detail: '宿主未提供可写的凭据服务，无法保存登录（请手动设置 VELA_CONTROL_KEY）' }
    }
    try {
      await credentials.set(OPENDESIGN_REF, key)
      core.storage?.audit?.({
        op: 'quota.opendesign.signIn',
        target: OPENDESIGN_REF,
        result: 'ok',
        detail: 'device authorization approved; control key stored through the host credential service',
      }).catch?.(() => {})
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'store_failed', detail: `保存凭据失败：${String(error?.message ?? error).slice(0, 120)}` }
    }
  }

  /** Remove the stored key; the account's own CLI session is untouched. */
  async function clearControlKey() {
    const credentials = credentialsService()
    if (typeof credentials?.unset !== 'function') {
      return { ok: false, code: 'unsupported', detail: '宿主未提供可写的凭据服务，无法退出登录' }
    }
    try {
      await credentials.unset(OPENDESIGN_REF)
      return { ok: true }
    } catch (error) {
      return { ok: false, code: 'store_failed', detail: `清除凭据失败：${String(error?.message ?? error).slice(0, 120)}` }
    }
  }

  /**
   * Where the plugin asks for quota. A deployment usually points at a non-default
   * port (a local LiteLLM proxy, an OpenDesign daemon on another port), so the
   * value is read from the plugin's own settings, then the environment the
   * deployment already exports, then the shipped default.
   * @returns {Promise<{ opendesignPortal: string, opendesignSource: string }>}
   */
  async function endpointSettings() {
    let settings = {}
    try {
      const state = await core.storage.readState()
      settings = state !== null && typeof state === 'object' && typeof state.settings === 'object' && state.settings !== null ? state.settings : {}
    } catch {
      settings = {}
    }
    const stored = settings.endpoints !== null && typeof settings.endpoints === 'object' ? settings.endpoints : {}
    const storedPortal = typeof stored.opendesignPortal === 'string' ? stored.opendesignPortal.trim() : ''
    const envPortal = typeof process.env.OPEN_DESIGN_PORTAL === 'string' ? process.env.OPEN_DESIGN_PORTAL.trim() : ''
    const portal = storedPortal !== '' ? storedPortal : (envPortal !== '' ? envPortal : DEFAULT_PORTAL)
    const source = storedPortal !== '' ? 'settings' : (envPortal !== '' ? 'environment' : 'default')
    return { opendesignPortal: portal.replace(/\/+$/, ''), opendesignSource: source }
  }

  /**
   * Validate one endpoint override. Only http(s) and a real host are accepted,
   * because this string becomes a request target.
   * @param {unknown} value
   * @returns {{ ok: true, value: string } | { ok: false, detail: string }}
   */
  function validateEndpoint(value) {
    if (typeof value !== 'string') return { ok: false, detail: '端点必须是字符串' }
    const trimmed = value.trim()
    if (trimmed === '') return { ok: true, value: '' }
    let parsed
    try {
      parsed = new URL(trimmed)
    } catch {
      return { ok: false, detail: '端点不是合法 URL（示例：http://127.0.0.1:7457）' }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, detail: '端点只支持 http 或 https' }
    if (parsed.hostname === '') return { ok: false, detail: '端点缺少主机名' }
    return { ok: true, value: trimmed.replace(/\/+$/, '') }
  }

  /** Drop the detection cache so a fresh sign-in shows up on the next read. */
  function invalidateDetectCache() {
    detectCache = undefined
  }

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
      const value = await probeProvider({ provider, nowMs: Date.now(), proxy: proxyConfig(), core, detectProbe: (ref) => resolveRef({ core }, ref) })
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
    const configured = providersFromConfig(core.config?.quotaProviders)
    const explicit = configured.providers
    const problems = [...configured.problems]
    const autoDetect = core.config?.quotaAutoDetect !== false
    /** @type {Record<string, unknown>} */
    let detection = { enabled: autoDetect, detected: 0, skipped: [], notes: [], files: [] }
    let detected = []
    if (autoDetect) {
      const cacheMs = cacheSeconds() * 1000
      const cached = params.force === true || detectCache === undefined || Date.now() - detectCache.at >= cacheMs
        ? undefined
        : detectCache
      if (cached !== undefined) {
        detected = Array.isArray(cached.value.providers) ? cached.value.providers : []
        detection = {
          enabled: true,
          detected: detected.length,
          skipped: Array.isArray(cached.value.skipped) ? cached.value.skipped : [],
          notes: Array.isArray(cached.value.notes) ? cached.value.notes : [],
          files: Array.isArray(cached.value.files) ? cached.value.files : [],
          cached: true,
          cacheAgeMs: Date.now() - cached.at,
        }
      } else {
        try {
          const proxy = proxyConfig()
          const endpoint = await endpointSettings()
          const found = await detectProviders({
            core,
            proxy: proxy === null ? null : { http: proxy.http, https: proxy.https },
            portal: endpoint.opendesignPortal,
          })
          detected = found.providers
          detection = {
            enabled: true,
            detected: found.providers.length,
            skipped: found.skipped.slice(0, 20),
            notes: found.notes.slice(0, 6),
            files: found.files.slice(0, 4).map((file) => path.basename(file)),
          }
          detectCache = {
            at: Date.now(),
            value: {
              providers: found.providers,
              skipped: detection.skipped,
              notes: detection.notes,
              files: detection.files,
            },
          }
        } catch (error) {
          detection = { enabled: true, detected: 0, skipped: [], notes: [`自动发现失败：${String(error?.message ?? error).slice(0, 160)}`], files: [] }
        }
      }
    }
    // Explicit configuration wins: a detected row is skipped when the same
    // flavour already covers that endpoint.
    const covered = new Set(explicit.map((provider) => `${provider.flavor}|${provider.baseUrl}`))
    const merged = [...explicit]
    for (const provider of detected) {
      const key = `${provider.flavor}|${normalizeBaseUrl(provider.baseUrl ?? DEFAULT_BASE_URLS[provider.flavor] ?? '')}`
      if (covered.has(key)) continue
      const normalized = normalizeProvider(provider, merged.length)
      if (normalized.ok !== true) continue
      merged.push(normalized.provider)
      covered.add(key)
    }
    const providers = merged
    if (providers.length === 0) {
      return {
        available: false,
        configured: 0,
        reason: '还没有配置任何额度提供方：在插件配置里添加 quotaProviders 后，这里会显示各家套餐的滚动窗口或账户余额',
        hint: `支持的 flavor：${Object.keys(CATALOG).join(' / ')}；不配置时插件不会发出任何网络请求`,
        providers: [],
        problems,
        detection,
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
      detection,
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
      /**
       * The endpoints a deployment can point somewhere else. Returned with their
       * source so the UI can say "from your settings" or "the shipped default".
       */
      'quota.endpoints.get': async () => {
        const endpoint = await endpointSettings()
        return {
          opendesignPortal: endpoint.opendesignPortal,
          opendesignSource: endpoint.opendesignSource,
          defaultPortal: DEFAULT_PORTAL,
        }
      },
      /**
       * Store the endpoint overrides in the plugin's own settings. An empty value
       * clears the override and falls back to the environment, then the default.
       */
      'quota.endpoints.set': async (params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) {
          throw forbidden('修改端点需要已认证的本地会话')
        }
        const p = core.util.paramsObject(params)
        const checked = validateEndpoint(p.opendesignPortal)
        if (checked.ok !== true) throw badRequest(checked.detail)
        await core.storage.updateState((state) => {
          const settings = state.settings !== null && typeof state.settings === 'object' ? state.settings : {}
          const endpoints = settings.endpoints !== null && typeof settings.endpoints === 'object' ? settings.endpoints : {}
          if (checked.value === '') delete endpoints.opendesignPortal
          else endpoints.opendesignPortal = checked.value
          settings.endpoints = endpoints
          state.settings = settings
          return state
        })
        await core.storage
          .audit({ op: 'quota.endpoints.set', target: 'settings', result: 'ok', detail: `opendesignPortal=${checked.value === '' ? '(cleared)' : checked.value}` })
          .catch(() => {})
        invalidateDetectCache()
        return await (async () => {
          const endpoint = await endpointSettings()
          return { opendesignPortal: endpoint.opendesignPortal, opendesignSource: endpoint.opendesignSource, defaultPortal: DEFAULT_PORTAL }
        })()
      },
      /** Whether a control key is already stored, for the sign-in card's state. */
      'quota.opendesign.status': async () => {
        const credentials = credentialsService()
        let signedIn = false
        if (typeof credentials?.resolve === 'function') {
          try {
            const resolved = await credentials.resolve(OPENDESIGN_REF)
            signedIn = typeof resolved?.value === 'string' && resolved.value.length > 0
          } catch {
            signedIn = false
          }
        }
        if (!signedIn) {
          const fromEnvironment = process.env[OPENDESIGN_REF]
          signedIn = typeof fromEnvironment === 'string' && fromEnvironment.length > 0
        }
        return { signedIn, keyRef: OPENDESIGN_REF, pending: pendingCount(), controlBase: OPENDESIGN_CONTROL_BASE }
      },
      /**
       * Start an OpenDesign device authorization. The browser is opened by the
       * client; this side returns only what the user must see. `deviceSecret`
       * stays in this process.
       */
      'quota.opendesign.start': async (params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) {
          throw forbidden('登录操作需要已认证的本地会话')
        }
        const answer = await startAuthorization({
          get: (url, options) => controlPlaneGet(url, options),
          baseUrl: core.config?.quotaOpenDesignBaseUrl ?? null,
          host: 'dsh-agent-control-center',
        })
        if (answer.ok !== true) throw badRequest(answer.detail, { hint: answer.code })
        return answer.value
      },
      /**
       * Poll one pending authorization. On approval the key is stored through the
       * host's credentials service and never returned to the caller.
       */
      'quota.opendesign.poll': async (params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) {
          throw forbidden('登录操作需要已认证的本地会话')
        }
        const p = core.util.paramsObject(params)
        const deviceId = core.util.strParam(p, 'deviceId', { required: true, max: 256 })
        const answer = await pollAuthorization({
          get: (url, options) => controlPlaneGet(url, options),
          baseUrl: core.config?.quotaOpenDesignBaseUrl ?? null,
          deviceId,
        })
        if (answer.ok !== true) throw badRequest(answer.detail, { hint: answer.code })
        if (answer.state === 'pending') return answer
        const stored = await storeControlKey(answer.controlKey)
        if (stored.ok !== true) {
          throw (stored.code === 'unsupported' ? unsupported : badRequest)(stored.detail, { hint: stored.code })
        }
        invalidateDetectCache()
        return { state: 'authorized', user: answer.user, stored: true }
      },
      /** Forget the stored OpenDesign key locally; the account keeps its CLI session. */
      'quota.opendesign.signOut': async (_params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) {
          throw forbidden('退出登录需要已认证的本地会话')
        }
        const answer = await clearControlKey()
        if (answer.ok !== true) {
          throw (answer.code === 'unsupported' ? unsupported : badRequest)(answer.detail, { hint: answer.code })
        }
        invalidateDetectCache()
        return { signedOut: true }
      },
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
