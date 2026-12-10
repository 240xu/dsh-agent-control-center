/**
 * Core assembly: configuration validation, plugin storage root, path fence,
 * and the capability table every module shares.
 * @module dsh-agent-control-center/core
 */
import os from 'node:os'
import path from 'node:path'
import { createCaps } from './caps.js'
import { createPathFence, isInside as isInsidePath } from './paths.js'
import { createStore } from './store.js'
import * as errors from './errors.js'
import * as util from './util.js'
import { normaliseHolidays, normalisePeakWindows, DEFAULT_OFF_PEAK_RATIO } from './peak-window.js'
import { PRICE_TABLE_NAME } from './price-table.js'

export const STORAGE_DIRNAME = 'dsh-agent-control-center'

/** Field defaults; exported so read-only surfaces can say what differs from them. */
/** @type {Readonly<Record<string, unknown>>} */
export const CONFIG_DEFAULTS = Object.freeze({
  enabled: true,
  storageDir: '',
  exposeDelete: false,
  maxBackups: 20,
  usageRetentionDays: 180,
  usageReplaySessions: 200,
  /**
   * How many recently active sessions the usage-record list reads. Records are
   * rebuilt from logs on demand, so this is the read budget, not a stored limit.
   */
  usageRecordsSessions: 20,
  usageReplayDays: 30,
  // A single session log larger than this is left out of the replay, and the
  // Usage page says so. The default covers every log this deployment has seen
  // (the largest is ~32 MiB compressed / 105 MB of JSON, which folds in well
  // under a second), so the skip needs a deliberate raise rather than a silent one.
  usageMaxLogBytes: 128 * 1024 * 1024,
  aiAnalysisEnabled: false,
  // Subscription windows are opt-in: with an empty list the plugin makes no
  // outbound request at all (see docs/18-SUBSCRIPTION-QUOTAS.md).
  quotaProviders: Object.freeze([]),
  quotaAutoDetect: true,
  // Local login files (gh / Claude / Codex / Gemini / Command Code) are not model
  // providers this harness configured, so they are never adopted silently: their
  // plans are not the ones the profile runs on.
  quotaDetectLocalLogins: false,
  quotaCacheSeconds: 300,
  quotaProxy: '',
  // null keeps each module's own default; a number applies to every cached
  // module, an object tunes one module id at a time.
  cacheTtlMs: null,
  // Outbound proxy for the remote-access module's Cloudflare API calls. Empty
  // means "use HTTPS_PROXY/HTTP_PROXY from the environment", which is how a
  // egress-filtered deployment reaches the API without configuration.
  remoteProxy: '',
  // Optional price list for the usage panel's cost column, in USD (or the
  // entry's currency) per million tokens. Entries here win over every other
  // source; the panel labels which source produced a cost.
  usagePrices: Object.freeze([]),
  // Optional local LiteLLM `model_prices_and_context_window.json`. The plugin
  // never downloads it: an operator-supplied file fills prices for models the
  // built-in table does not cover.
  usagePriceTablePath: '',
  // DeepSeek's published rates are the last-resort source, dated in the panel.
  usageBuiltinPrices: true,
  /**
   * Providers allowed to use the built-in DeepSeek price table. The table is
   * DeepSeek's own published list; a relay, free route or plan-allowance
   * endpoint must be priced through `usagePrices` instead, or stay unpriced.
   */
  usageBuiltinProviders: Object.freeze(['deepseek']),
  // A model whose $/M is this many times the window median is flagged as an
  // outlier: the usual signal that a price entry is in the wrong unit.
  usageOutlierFactor: 3,
  // Peak windows in UTC minutes (`days` are UTC weekdays, 1 = Monday). The
  // default matches DeepSeek's published rule; off-peak rates are the ratio of
  // peak rates. `usagePeakHolidays` lists local calendar dates (YYYY-MM-DD) that
  // are fully off-peak; when empty the peak badge says the calendar is not
  // configured, because a weekday holiday would otherwise bill at peak silently.
  usagePeakWindows: Object.freeze([]),
  usagePeakHolidays: Object.freeze([]),
  usageOffPeakRatio: DEFAULT_OFF_PEAK_RATIO,
  // Automatic continuation after a restart. `autoContinue` is the deployment
  // allow (on by default); the user switch in the plugin UI is what actually
  // opts in, and it defaults to OFF. `notify` only records candidates, `auto`
  // continues them once per boot with a bounded attempt budget.
  autoContinue: true,
  autoContinueMode: 'off',
  autoContinueMaxAttempts: 2,
  autoContinueCooldownMs: 120_000,
  autoContinueStaleMs: 300_000,
  autoContinueTurnTimeoutMs: 600_000,
  autoContinueMaxPerPass: 3,
  /**
   * Delay before the boot pass, so the host has settled. Deployment-varying
   * (slow disks need more); tests set 0 to exercise the same code path.
   */
  autoContinueFirstPassDelayMs: 8_000,
  // Copy the host's own retry action for crash-interrupted turns: resolve the
  // Session's Agent and hand it an empty `retry` message, so the log records the
  // same message shape as an official retry instead of fabricated text.
  autoContinueCopyRetry: true,
  // Last-resort fallback: append a visible user turn. Off by default.
  autoContinueTextFallback: false,
  autoContinuePrompt: '继续未完成的任务；不要重复已经产生外部影响的工具调用。',
  // Browser origins that may call this plugin's HTTP channel on top of its own
  // listener authority (a reverse proxy, an SSH port-forward, a tunnel domain).
  // Empty keeps the strict same-origin, loopback-host behaviour.
  allowedOrigins: Object.freeze([]),
})

/** Provider flavours the quota module can talk to; kept in sync with lib/core/quota.js. */
const QUOTA_FLAVOR_NAMES = new Set([
  'anthropic-oauth', 'codex-chatgpt', 'zai-coding-plan', 'command-code', 'opencode-go',
  'minimax-coding-plan', 'gemini-code-assist', 'github-copilot', 'openrouter', 'deepseek',
  'moonshot', 'xai', 'xiaomi-mimo', 'opendesign-vela-cloud',
  'zenmux', 'litellm', 'sub2api', 'new-api',
])
/** Fields one provider entry may carry; anything else is a typo. */
const QUOTA_ENTRY_FIELDS = new Set([
  'id', 'flavor', 'label', 'baseUrl', 'credentialsPath', 'apiKey', 'apiKeyEnv',
  'organization', 'project', 'enabled', 'workspaceId',
])

/**
 * Validate the quota configuration. Every entry is checked here so a typo fails
 * at load instead of turning into a silently empty dashboard.
 * @param {Record<string, unknown>} config
 * @returns {void}
 */
function validateQuota(config) {
  if (typeof config.quotaAutoDetect !== 'boolean') {
    throw new Error('agent-control-center: config.quotaAutoDetect must be true or false')
  }
  if (typeof config.quotaDetectLocalLogins !== 'boolean') {
    throw new Error('agent-control-center: config.quotaDetectLocalLogins must be true or false')
  }
  const providers = config.quotaProviders
  if (!Array.isArray(providers)) throw new Error('agent-control-center: config.quotaProviders must be an array')
  const seen = new Set()
  for (const entry of providers) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('agent-control-center: every quotaProviders entry must be an object')
    }
    for (const key of Object.keys(entry)) {
      if (!QUOTA_ENTRY_FIELDS.has(key)) throw new Error(`agent-control-center: unknown quotaProviders field "${key}"`)
    }
    if (typeof entry.flavor !== 'string' || !QUOTA_FLAVOR_NAMES.has(entry.flavor)) {
      throw new Error(`agent-control-center: quotaProviders[].flavor must be one of ${[...QUOTA_FLAVOR_NAMES].join(' / ')}`)
    }
    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      throw new Error('agent-control-center: every quotaProviders entry needs a non-empty id')
    }
    if (seen.has(entry.id)) throw new Error(`agent-control-center: duplicate quotaProviders id "${entry.id}"`)
    seen.add(entry.id)
    for (const key of ['label', 'baseUrl', 'credentialsPath', 'apiKey', 'apiKeyEnv', 'organization', 'project']) {
      if (entry[key] !== undefined && typeof entry[key] !== 'string') {
        throw new Error(`agent-control-center: quotaProviders[${entry.id}].${key} must be a string`)
      }
    }
    if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
      throw new Error(`agent-control-center: quotaProviders[${entry.id}].enabled must be a boolean`)
    }
    if (entry.baseUrl !== undefined) {
      // The probe sends a credential to this URL, so only http(s) may be used and
      // the host must be present: `file:`, `gopher:` or a bare path are refused.
      let parsed
      try {
        parsed = new URL(entry.baseUrl)
      } catch {
        throw new Error(`agent-control-center: quotaProviders[${entry.id}].baseUrl must be an absolute URL`)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error(`agent-control-center: quotaProviders[${entry.id}].baseUrl must use http or https`)
      }
      if (parsed.hostname === '') {
        throw new Error(`agent-control-center: quotaProviders[${entry.id}].baseUrl needs a host`)
      }
    }
    // Every flavour names either a login file or an environment variable, so an
    // entry without an explicit credential is still resolvable; a missing login
    // is reported at query time as `unauthenticated` with the path it looked for.
    const needsExplicitCredential = entry.flavor === 'opencode-go' && entry.credentialsPath === undefined
    if (needsExplicitCredential && entry.apiKey === undefined && entry.apiKeyEnv === undefined) {
      throw new Error(`agent-control-center: quotaProviders[${entry.id}] (${entry.flavor}) needs apiKey or apiKeyEnv`)
    }
  }
  const seconds = config.quotaCacheSeconds
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 0 || seconds > 3600) {
    throw new Error('agent-control-center: config.quotaCacheSeconds must be an integer in [0, 3600]')
  }
  if (typeof config.quotaProxy !== 'string') throw new Error('agent-control-center: config.quotaProxy must be a string')
  if (config.quotaProxy.length > 0 && !/^https?:\/\//.test(config.quotaProxy)) {
    throw new Error('agent-control-center: config.quotaProxy must start with http:// or https://')
  }
  const AUTO_CONTINUE_MODES = new Set(['off', 'notify', 'auto'])
  if (typeof config.autoContinue !== 'boolean') throw new Error('agent-control-center: config.autoContinue must be a boolean')
  if (typeof config.autoContinueMode !== 'string' || !AUTO_CONTINUE_MODES.has(config.autoContinueMode)) {
    throw new Error('agent-control-center: config.autoContinueMode must be one of off / notify / auto')
  }
  if (typeof config.autoContinueCopyRetry !== 'boolean') throw new Error('agent-control-center: config.autoContinueCopyRetry must be a boolean')
  if (typeof config.autoContinueTextFallback !== 'boolean') throw new Error('agent-control-center: config.autoContinueTextFallback must be a boolean')
  if (typeof config.autoContinuePrompt !== 'string' || config.autoContinuePrompt.trim().length === 0) {
    throw new Error('agent-control-center: config.autoContinuePrompt must be a non-empty string')
  }
  if (config.autoContinuePrompt.length > 200) throw new Error('agent-control-center: config.autoContinuePrompt must be at most 200 characters')
  if (typeof config.remoteProxy !== 'string') throw new Error('agent-control-center: config.remoteProxy must be a string')
  if (config.remoteProxy.length > 0 && !/^https?:\/\//.test(config.remoteProxy)) {
    throw new Error('agent-control-center: config.remoteProxy must start with http:// or https://')
  }
}

/** Cache lifetimes are keyed by module id; anything else is a typo. */
const CACHE_TTL_KEYS = new Set(['tools', 'sessions', 'diagnostics', 'diagnosticsSummary', 'recovery'])
/** One hour. A longer lifetime would let a page show stale host state for a day. */
const CACHE_TTL_MAX_MS = 3_600_000

/**
 * Accept `null` (module defaults), a number (all modules), or an object keyed by
 * module id. Ranges are validated here so the cache never clamps a typo silently.
 * @param {unknown} value
 * @returns {void}
 */
function validateCacheTtl(value) {
  if (value === null) return
  const valid = (candidate) => typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 0 && candidate <= CACHE_TTL_MAX_MS
  if (typeof value === 'number') {
    if (!valid(value)) throw new Error(`agent-control-center: config.cacheTtlMs must be an integer in [0, ${CACHE_TTL_MAX_MS}]`)
    return
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('agent-control-center: config.cacheTtlMs must be null, a number, or an object keyed by module id')
  }
  for (const [key, entry] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
    if (!CACHE_TTL_KEYS.has(key)) {
      throw new Error(`agent-control-center: config.cacheTtlMs.${key} is not a cached module (${[...CACHE_TTL_KEYS].join(', ')})`)
    }
    if (!valid(entry)) throw new Error(`agent-control-center: config.cacheTtlMs.${key} must be an integer in [0, ${CACHE_TTL_MAX_MS}]`)
  }
}

/** One configured origin may not exceed this length; the fence compares strings. */
const MAX_ORIGIN_LENGTH = 300
/** Enough for a deployment's tunnel, LAN alias and proxy in one list. */
const MAX_ALLOWED_ORIGINS = 20

/**
 * Validate `allowedOrigins` and replace each entry with its canonical origin.
 * An origin is scheme + host + port: a path, query, fragment or userinfo is a
 * typo, and accepting one would silently widen the fence to something that is
 * not an origin at all.
 * @param {Record<string, unknown>} config
 * @returns {void}
 */
function validateAllowedOrigins(config) {
  const value = config.allowedOrigins
  if (!Array.isArray(value)) throw new Error('agent-control-center: config.allowedOrigins must be an array of origins')
  if (value.length > MAX_ALLOWED_ORIGINS) {
    throw new Error(`agent-control-center: config.allowedOrigins accepts at most ${MAX_ALLOWED_ORIGINS} entries`)
  }
  const canonical = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error('agent-control-center: every allowedOrigins entry must be a non-empty string')
    }
    const text = entry.trim()
    if (text.length > MAX_ORIGIN_LENGTH) {
      throw new Error(`agent-control-center: allowedOrigins entry exceeds ${MAX_ORIGIN_LENGTH} characters`)
    }
    let url
    try {
      url = new URL(text)
    } catch {
      throw new Error(`agent-control-center: allowedOrigins entry "${text}" is not an absolute URL`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`agent-control-center: allowedOrigins entry "${text}" must use http or https`)
    }
    if (url.username.length > 0 || url.password.length > 0) {
      throw new Error(`agent-control-center: allowedOrigins entry "${text}" must not carry credentials`)
    }
    if (url.pathname !== '/' || url.search.length > 0 || url.hash.length > 0) {
      throw new Error(`agent-control-center: allowedOrigins entry "${text}" must be an origin (no path, query or fragment)`)
    }
    if (!canonical.includes(url.origin)) canonical.push(url.origin)
  }
  config.allowedOrigins = canonical
}

/** Currencies a price entry may name; a free-form code would break totals. */
const PRICE_CURRENCIES = new Set(['USD', 'CNY', 'EUR'])
/** Fields one price entry may carry; anything else is a typo. */
const PRICE_ENTRY_FIELDS = new Set(['provider', 'model', 'currency', 'input', 'output', 'cacheRead', 'cacheWrite', 'offPeakRatio', 'offPeak'])
const MAX_PRICE_ENTRIES = 200
/** Per-million prices above this are almost certainly a units mistake. */
const MAX_PRICE_PER_MILLION = 100_000

/**
 * Validate the optional price list used for cost estimation. Amounts are per
 * million tokens; a missing cache price defaults to the input price, which is
 * the common provider behaviour.
 * @param {Record<string, unknown>} config
 * @returns {void}
 */
function validateUsagePrices(config) {
  const entries = config.usagePrices
  if (!Array.isArray(entries)) throw new Error('agent-control-center: config.usagePrices must be an array')
  if (entries.length > MAX_PRICE_ENTRIES) throw new Error(`agent-control-center: config.usagePrices accepts at most ${MAX_PRICE_ENTRIES} entries`)
  const seen = new Set()
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('agent-control-center: every usagePrices entry must be an object')
    }
    for (const key of Object.keys(entry)) {
      if (!PRICE_ENTRY_FIELDS.has(key)) throw new Error(`agent-control-center: unknown usagePrices field "${key}"`)
    }
    if (typeof entry.model !== 'string' || entry.model.trim().length === 0) {
      throw new Error('agent-control-center: usagePrices[].model must be a non-empty string')
    }
    if (entry.provider !== undefined && (typeof entry.provider !== 'string' || entry.provider.trim().length === 0)) {
      throw new Error('agent-control-center: usagePrices[].provider must be a non-empty string when present')
    }
    const currency = entry.currency === undefined ? 'USD' : entry.currency
    if (typeof currency !== 'string' || !PRICE_CURRENCIES.has(currency)) {
      throw new Error(`agent-control-center: usagePrices[].currency must be one of ${[...PRICE_CURRENCIES].join(' / ')}`)
    }
    for (const field of ['input', 'output']) {
      if (typeof entry[field] !== 'number' || !Number.isFinite(entry[field]) || entry[field] < 0 || entry[field] > MAX_PRICE_PER_MILLION) {
        throw new Error(`agent-control-center: usagePrices[].${field} must be a number in [0, ${MAX_PRICE_PER_MILLION}]`)
      }
    }
    if (entry.offPeak !== undefined && typeof entry.offPeak !== 'boolean') {
      throw new Error('agent-control-center: usagePrices[].offPeak must be a boolean')
    }
    if (entry.offPeakRatio !== undefined && (typeof entry.offPeakRatio !== 'number' || !(entry.offPeakRatio > 0) || !(entry.offPeakRatio <= 1))) {
      throw new Error('agent-control-center: usagePrices[].offPeakRatio must be a number in (0, 1]')
    }
    for (const field of ['cacheRead', 'cacheWrite']) {
      if (entry[field] === undefined) continue
      if (typeof entry[field] !== 'number' || !Number.isFinite(entry[field]) || entry[field] < 0 || entry[field] > MAX_PRICE_PER_MILLION) {
        throw new Error(`agent-control-center: usagePrices[].${field} must be a number in [0, ${MAX_PRICE_PER_MILLION}]`)
      }
    }
    const key = `${String(entry.provider ?? '')}|${entry.model}|${currency}`
    if (seen.has(key)) throw new Error(`agent-control-center: duplicate usagePrices entry for ${key}`)
    seen.add(key)
  }
  // Canonicalise: a cache price that is absent falls back to the input price,
  // which is the common provider behaviour (cached input billed as input), and
  // the currency default becomes explicit so the panel never prints "undefined".
  config.usagePrices = entries.map((entry) => ({
    model: entry.model,
    ...(entry.provider === undefined ? {} : { provider: entry.provider }),
    currency: entry.currency === undefined ? 'USD' : entry.currency,
    input: entry.input,
    output: entry.output,
    cacheRead: entry.cacheRead === undefined ? entry.input : entry.cacheRead,
    cacheWrite: entry.cacheWrite === undefined ? entry.input : entry.cacheWrite,
    // Explicit opt-in to DeepSeek's off-peak discount; dropped when absent so a
    // plain price keeps billing flat all day.
    ...(entry.offPeak === undefined ? {} : { offPeak: entry.offPeak }),
    ...(entry.offPeakRatio === undefined ? {} : { offPeakRatio: entry.offPeakRatio }),
  }))
}

/**
 * Validate the row config. Misconfiguration fails loud at load
 * (AGENTS.md: no silent defaults for deployment choices).
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
export function normalizeConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('agent-control-center: config must be an object')
  }
  const input = /** @type {Record<string, unknown>} */ (raw)
  const config = { ...CONFIG_DEFAULTS }
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    if (!(key in CONFIG_DEFAULTS)) throw new Error(`agent-control-center: unknown config field "${key}"`)
    config[key] = value
  }
  const bool = (key) => {
    if (typeof config[key] !== 'boolean') throw new Error(`agent-control-center: config.${key} must be a boolean`)
  }
  const int = (key, min, max) => {
    const value = config[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`agent-control-center: config.${key} must be an integer in [${min}, ${max}]`)
    }
  }
  bool('enabled')
  bool('exposeDelete')
  bool('aiAnalysisEnabled')
  if (typeof config.storageDir !== 'string') throw new Error('agent-control-center: config.storageDir must be a string')
  int('maxBackups', 1, 200)
  int('usageRetentionDays', 7, 730)
  int('usageReplaySessions', 1, 2000)
  int('usageRecordsSessions', 1, 200)
  int('usageReplayDays', 1, 365)
  int('usageMaxLogBytes', 1024 * 1024, 4 * 1024 * 1024 * 1024)
  int('usageOutlierFactor', 1.5, 20)
  if (typeof config.usagePriceTablePath !== 'string') throw new Error('agent-control-center: config.usagePriceTablePath must be a string')
  if (config.usagePriceTablePath.length > 1_024) throw new Error('agent-control-center: config.usagePriceTablePath is too long')
  bool('usageBuiltinPrices')
  // A list of provider prefixes, not a free-form structure: each entry must be a
  // non-empty string, and an entry that is a number or object is a typo.
  if (!Array.isArray(config.usageBuiltinProviders)) {
    throw new Error('agent-control-center: config.usageBuiltinProviders must be an array')
  }
  if (config.usageBuiltinProviders.length > 20) {
    throw new Error('agent-control-center: config.usageBuiltinProviders accepts at most 20 entries')
  }
  config.usageBuiltinProviders = config.usageBuiltinProviders.map((entry) => {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error('agent-control-center: config.usageBuiltinProviders entries must be non-empty strings')
    }
    return entry.trim()
  })
  const ratio = Number(config.usageOffPeakRatio)
  if (!Number.isFinite(ratio) || ratio < 0.1 || ratio > 1) throw new Error('agent-control-center: config.usageOffPeakRatio must be in [0.1, 1]')
  config.usageOffPeakRatio = ratio
  const peakWindows = normalisePeakWindows(config.usagePeakWindows)
  config.usagePeakWindows = peakWindows === null ? [] : peakWindows
  config.usagePeakHolidays = normaliseHolidays(config.usagePeakHolidays)
  int('autoContinueMaxAttempts', 1, 10)
  int('autoContinueCooldownMs', 60_000, 86_400_000)
  int('autoContinueStaleMs', 60_000, 86_400_000)
  int('autoContinueTurnTimeoutMs', 60_000, 3_600_000)
  int('autoContinueMaxPerPass', 1, 20)
  int('autoContinueFirstPassDelayMs', 0, 60_000)
  validateCacheTtl(config.cacheTtlMs)
  validateAllowedOrigins(config)
  validateUsagePrices(config)
  validateQuota(config)
  if (!config.enabled) return config

  const dshHome = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  if (config.storageDir.length > 0 && !path.isAbsolute(config.storageDir)) {
    throw new Error('agent-control-center: config.storageDir must be an absolute path')
  }
  config.storageRoot = config.storageDir.length > 0 ? config.storageDir : path.join(dshHome, STORAGE_DIRNAME)
  config.dshHome = dshHome
  return config
}

/**
 * @param {{
 *   ctx: { get(name: string): unknown },
 *   config: Record<string, any>,
 *   log: { info: (message: string) => void, warn: (message: string) => void, error: (message: string) => void },
 * }} options
 * @returns {Record<string, any>}
 */
export function createCore(options) {
  const { ctx, config, log } = options
  const storage = createStore({
    root: config.storageRoot,
    log: log.warn,
    maxBackups: config.maxBackups,
  })
  // Read roots include the harness install so diagnostics can read the running
  // version; write roots stay limited to the plugin home and the working tree.
  const readRoots = [config.dshHome, process.cwd()]
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR.length > 0) {
    readRoots.push(process.env.DSH_INSTALL_DIR)
  }
  const writeRoots = [config.dshHome, process.cwd()]
  // `$DSH_HOME` is a read root because the user-global AGENTS.md lives there.
  // The rest of that directory holds credentials, provider keys, profiles and
  // durable session storage, so the fence refuses those even if a future
  // caller asks for them by path.
  const denySensitive = (absolute) => {
    if (!isInsidePath(config.dshHome, absolute)) return null
    const relative = path.relative(config.dshHome, absolute)
    /** @type {string} */
    const top = relative.split(path.sep)[0]
    if (top === 'AGENTS.md' || top === 'CLAUDE.md' || top === 'AGENTS.local.md' || top === 'CLAUDE.local.md') return null
    if (top === 'llm.env' || top === '.npmrc' || top === '.credentials.yaml' || top.startsWith('.credentials') || top.startsWith('.workbuddy')) {
      return '该路径属于宿主凭据/密钥，插件不读取也不写入'
    }
    // The settings-section scan reads plugin bundles: package code, never user
    // data. `profiles/<name>/node_modules/**` is allowed for reads and writes
    // are still refused by the write allow-list in module A.
    if (top === 'profiles') {
      const parts = relative.split(path.sep)
      // Plugin code lives under `node_modules`; the scan reads that subtree.
      if (parts.length >= 3 && parts[2] === 'node_modules') return null
      // Directory traversal (`profiles`, `profiles/<name>`) is allowed so a
      // caller can list packages. Profile files never are: a file name in this
      // tree carries an extension (`.npmrc`, `cordis.patch.yml`, `package.json`),
      // a profile directory name does not.
      if (parts.length <= 2 && !path.basename(relative).includes('.')) return null
      return '该目录属于宿主内部数据，插件不读取也不写入'
    }
    if (top === 'storages' || top === 'skills' || top === '.git') {
      return '该目录属于宿主内部数据，插件不读取也不写入'
    }
    return null
  }
  const paths = createPathFence({ readRoots, writeRoots, log: log.warn, deny: denySensitive })
  const caps = createCaps({ ctx, log: log.warn })
  /**
   * Recent HTTP decisions (bounded) so the health page can explain a 401/403
   * with the exact host, origin and layer that produced it.
   */
  const accessTrail = []
  return {
    ctx,
    config,
    log,
    storage,
    paths,
    caps,
    util,
    errors,
    /** Keep the newest `MAX` decisions; no cookies, no bodies, no tokens. */
    recordAccess(info) {
      accessTrail.push({ at: Date.now(), ...info })
      if (accessTrail.length > 50) accessTrail.splice(0, accessTrail.length - 50)
    },
    accessTrail,
    startedAt: Date.now(),
    /** Plugin version, filled by the host entry so modules can report it. */
    version: '0.0.0',
  }
}
