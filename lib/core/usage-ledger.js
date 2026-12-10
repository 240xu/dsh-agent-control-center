/**
 * Module D ledger: the on-disk usage document, the idempotent fold that turns
 * `assistant/message` events into counted tokens, and the read-side views the
 * usage page renders.
 *
 * Token field mapping (source: `@deepseek-ai/dsh-llm/src/types.ts:174-196`
 * `TokenUsage`, and `@deepseek-ai/dsh-token-meter/src/index.ts:56-62`
 * `usageTokens()`):
 * - `inputTokens` is **uncached input only**; cache hits are reported in
 *   `cacheReadTokens` / `cacheWriteTokens` (the three are disjoint).
 * - billed input = inputTokens + cacheReadTokens + cacheWriteTokens.
 * - total = billed input + outputTokens. `reasoningTokens` is a subset of
 *   output, so it is stored for display and never added to the total.
 *
 * `days` is keyed by **local calendar day** and every key is round-trip
 * validated, so a bad key can never create a bucket that outlives pruning.
 * @module dsh-agent-control-center/core/usage-ledger
 */
import { daysAgo, isLocalDayKey, localDayKey } from './util.js'

/** Upper bound on remembered log revisions; a replay keeps at most one per candidate. */
export const MAX_LOG_REVISIONS = 600

/** Ledger document version written by this module. */
const LEDGER_VERSION = 1

/** Provider/model bucket used when a session event carries no resolvable route. */
export const UNKNOWN_KEY = 'unknown'

/** Stored counters of one provider+model bucket (derived totals are not persisted). */
export const BUCKET_FIELDS = Object.freeze([
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningTokens',
  'calls',
])

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const MAX_KEY_LENGTH = 120
const MAX_ID_LENGTH = 200
/** Upper bound on chart rows returned to the client (PROMPT-FINAL §5.3). */
export const MAX_CHART_PROVIDERS = 20
/** Upper bound on model sub-bars per provider row. */
export const MAX_CHART_MODELS = 20

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Make one provider/model string safe as an object key: control characters are
 * stripped, prototype-pollution names collapse to `unknown`, and the key is
 * length-capped.
 * @param {unknown} value
 * @returns {string}
 */
export function safeKey(value) {
  if (typeof value !== 'string') return UNKNOWN_KEY
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_KEY_LENGTH)
  if (cleaned.length === 0 || FORBIDDEN_KEYS.has(cleaned)) return UNKNOWN_KEY
  return cleaned
}

/**
 * Make one session id safe as a cursor key without merging distinct sessions.
 * @param {unknown} value
 * @returns {string | null}
 */
export function safeSessionId(value) {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_ID_LENGTH)
  if (cleaned.length === 0) return null
  return FORBIDDEN_KEYS.has(cleaned) ? `session:${cleaned}` : cleaned
}

/**
 * A detached, frozen copy of one structured error explanation.
 * @param {string} code
 * @param {string} message
 * @param {string} [hint]
 */
export function explanation(code, message, hint) {
  return { code, message, ...(hint === undefined ? {} : { hint }) }
}

/** @returns {{ inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number, reasoningTokens: number, calls: number }} */
export function emptyBucket() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    calls: 0,
  }
}

/** @param {unknown} value @returns {number} */
function counter(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.trunc(value)
}

/**
 * Normalize one `TokenUsage` record into a bucket contribution.
 * Returns `null` when the record is absent or unusable, which is how an
 * `assistant/message` without `usage` stays out of the call count.
 * @param {unknown} usage
 * @returns<ReturnType<typeof emptyBucket> | null>
 */
export function normalizeUsage(usage) {
  if (!isPlainObject(usage)) return null
  const inputTokens = counter(usage.inputTokens)
  const outputTokens = counter(usage.outputTokens)
  const cacheReadTokens = counter(usage.cacheReadTokens)
  const cacheWriteTokens = counter(usage.cacheWriteTokens)
  const reasoningTokens = counter(usage.reasoningTokens)
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens, calls: 1 }
}

/**
 * Add a contribution into a bucket, ignoring unknown fields.
 * @param {ReturnType<typeof emptyBucket>} target
 * @param {ReturnType<typeof emptyBucket>} contribution
 * @returns {ReturnType<typeof emptyBucket>}
 */
export function addBucket(target, contribution) {
  for (const field of BUCKET_FIELDS) target[field] = counter(target[field]) + counter(contribution[field])
  for (const window of ['peak', 'offPeak']) {
    const part = contribution?.[window]
    if (!isPlainObject(part)) continue
    const nested = isPlainObject(target[window]) ? target[window] : (target[window] = emptyBucket())
    addBucket(nested, part)
  }
  return target
}

/**
 * Sum buckets without mutating the inputs.
 * @param {Iterable<ReturnType<typeof emptyBucket>>} buckets
 * @returns {ReturnType<typeof emptyBucket>}
 */
export function sumBuckets(buckets) {
  const total = emptyBucket()
  for (const bucket of buckets) addBucket(total, bucket)
  return total
}

/**
 * Project a stored bucket into the public totals object, adding the derived
 * figures the page labels explicitly.
 *
 * The stored field keeps the host `TokenUsage` name (`inputTokens`, uncached
 * input only); the projection spells it `uncachedInputTokens`, matching
 * `dsh-token-meter/src/projection.ts:16` and `usage-projection.ts:22`.
 * @param {ReturnType<typeof emptyBucket>} bucket
 * @returns {{
 *   uncachedInputTokens: number, outputTokens: number, cacheReadTokens: number,
 *   cacheWriteTokens: number, reasoningTokens: number, calls: number,
 *   billedInputTokens: number, totalTokens: number,
 * }}
 */
/** @param {ReturnType<typeof emptyBucket>} base @returns {ReturnType<typeof projectBucket>} */
function projectBucket(base) {
  const billedInputTokens = base.inputTokens + base.cacheReadTokens + base.cacheWriteTokens
  return {
    uncachedInputTokens: base.inputTokens,
    outputTokens: base.outputTokens,
    cacheReadTokens: base.cacheReadTokens,
    cacheWriteTokens: base.cacheWriteTokens,
    reasoningTokens: base.reasoningTokens,
    calls: base.calls,
    billedInputTokens,
    totalTokens: billedInputTokens + base.outputTokens,
  }
}

export function totalsOf(bucket) {
  const base = emptyBucket()
  addBucket(base, bucket ?? emptyBucket())
  const totals = projectBucket(base)
  // Peak/off-peak sub-buckets are additive evidence for exact pricing: a day
  // whose events were classified carries both, a legacy day carries neither.
  const split = {}
  for (const window of ['peak', 'offPeak']) {
    if (!isPlainObject(bucket?.[window])) continue
    const nested = emptyBucket()
    addBucket(nested, bucket[window])
    split[window] = projectBucket(nested)
  }
  return { ...totals, split: Object.keys(split).length === 0 ? null : split }
}

/** @returns {ReturnType<typeof totalsOf>} */
export function zeroTotals() {
  return totalsOf(emptyBucket())
}

/** @returns {{ version: number, updatedAt: string, cursor: Record<string, {seq: number, updatedAt: string}>, days: Record<string, Record<string, Record<string, ReturnType<typeof emptyBucket>>>>, meta: Record<string, unknown> }} */
export function emptyLedgerDoc(now = new Date()) {
  return {
    version: LEDGER_VERSION,
    updatedAt: now.toISOString(),
    cursor: Object.create(null),
    /**
     * Last known provider/model per session. The live fold needs it after a
     * restart: a turn already in flight has no route event to learn from, and
     * without this the facts it produces are attributed to `unknown/unknown`
     * and the cursor then prevents a replay from repairing them.
     */
    routes: Object.create(null),
    days: Object.create(null),
    meta: {
      since: null,
      historyReplay: false,
      replayAt: null,
      replayStatus: 'never',
      sinceReason: null,
      lastError: null,
      skippedLarge: 0,
      skippedLargeBytes: 0,
      skippedLargeIds: [],
      maxLogBytes: 0,
      skippedUnchanged: 0,
      backlog: 0,
      logRevisions: {},
    },
  }
}

/**
 * Validate and normalize a raw ledger document: invalid day keys are dropped
 * (and reported), malformed counters collapse to 0, and the cursor keeps only
 * non-negative integer seqs.
 * @param {unknown} raw
 * @param {{ now?: Date }} [options]
 * @returns {{ doc: ReturnType<typeof emptyLedgerDoc>, rejectedDayKeys: string[], cursorEntries: number, dayCount: number }}
 */
export function sanitizeLedger(raw, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date()
  const doc = emptyLedgerDoc(now)
  const rejectedDayKeys = []
  if (!isPlainObject(raw)) return { doc, rejectedDayKeys, cursorEntries: 0, dayCount: 0 }

  if (isPlainObject(raw.days)) {
    for (const [key, value] of Object.entries(raw.days)) {
      if (!isLocalDayKey(key)) {
        rejectedDayKeys.push(key)
        continue
      }
      if (!isPlainObject(value)) continue
      const day = Object.create(null)
      for (const [providerName, models] of Object.entries(value)) {
        if (!isPlainObject(models)) continue
        const provider = safeKey(providerName)
        const bucketMap = day[provider] ?? (day[provider] = Object.create(null))
        for (const [modelName, bucket] of Object.entries(models)) {
          if (!isPlainObject(bucket)) continue
          const model = safeKey(modelName)
          const target = bucketMap[model] ?? (bucketMap[model] = emptyBucket())
          addBucket(target, bucket)
        }
      }
      if (Object.keys(day).length > 0) doc.days[key] = day
    }
  }

  if (isPlainObject(raw.cursor)) {
    for (const [rawId, value] of Object.entries(raw.cursor)) {
      const sessionId = safeSessionId(rawId)
      if (sessionId === null) continue
      const seq = isPlainObject(value) ? value.seq : value
      if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) continue
      const updatedAt = isPlainObject(value) && typeof value.updatedAt === 'string' ? value.updatedAt : now.toISOString()
      doc.cursor[sessionId] = { seq, updatedAt }
    }
  }

  if (isPlainObject(raw.routes)) {
    for (const [rawId, value] of Object.entries(raw.routes)) {
      const sessionId = safeSessionId(rawId)
      if (sessionId === null || !isPlainObject(value)) continue
      const provider = safeKey(value.provider)
      const model = safeKey(value.model)
      if (provider === UNKNOWN_KEY && model === UNKNOWN_KEY) continue
      const seq = typeof value.seq === 'number' && Number.isInteger(value.seq) && value.seq >= 0 ? value.seq : 0
      doc.routes[sessionId] = { provider, model, seq }
    }
  }

  if (isPlainObject(raw.meta)) {
    const meta = raw.meta
    doc.meta.since = typeof meta.since === 'string' ? meta.since : null
    doc.meta.historyReplay = meta.historyReplay === true
    doc.meta.replayAt = typeof meta.replayAt === 'string' ? meta.replayAt : null
    doc.meta.replayStatus = typeof meta.replayStatus === 'string' ? meta.replayStatus : 'never'
    // Every meta field a read path exposes must survive a write: dropping one here
    // silently disabled `lastError` and the oversized-log accounting.
    doc.meta.sinceReason = typeof meta.sinceReason === 'string' ? meta.sinceReason.slice(0, 300) : null
    doc.meta.lastError = typeof meta.lastError === 'string' ? meta.lastError.slice(0, 500) : null
    doc.meta.skippedLarge = Number.isInteger(meta.skippedLarge) && meta.skippedLarge >= 0 ? meta.skippedLarge : 0
    doc.meta.skippedLargeBytes =
      Number.isInteger(meta.skippedLargeBytes) && meta.skippedLargeBytes >= 0 ? meta.skippedLargeBytes : 0
    doc.meta.skippedLargeIds = Array.isArray(meta.skippedLargeIds)
      ? meta.skippedLargeIds.filter((id) => typeof id === 'string').slice(0, 20)
      : []
    doc.meta.maxLogBytes = Number.isInteger(meta.maxLogBytes) && meta.maxLogBytes > 0 ? meta.maxLogBytes : 0
    doc.meta.skippedUnchanged = Number.isInteger(meta.skippedUnchanged) && meta.skippedUnchanged >= 0 ? meta.skippedUnchanged : 0
    doc.meta.backlog = Number.isInteger(meta.backlog) && meta.backlog >= 0 ? meta.backlog : 0
    doc.meta.logRevisions = isPlainObject(meta.logRevisions)
      ? Object.fromEntries(
          Object.entries(meta.logRevisions)
            .filter(([id, revision]) => typeof id === 'string' && typeof revision === 'string' && revision.length > 0)
            .slice(0, MAX_LOG_REVISIONS)
            .map(([id, revision]) => [id, revision.slice(0, 300)]),
        )
      : {}
  }

  return { doc, rejectedDayKeys, cursorEntries: Object.keys(doc.cursor).length, dayCount: Object.keys(doc.days).length }
}

/** @param {string} sessionId @param {string} updatedAt @returns {{seq: number, updatedAt: string}} */
export function cursorEntry(seq, updatedAt) {
  return { seq: counter(seq), updatedAt }
}


/**
 * Highest counted event seq for one session, or -1 when the session was never
 * counted. This **is** the idempotency watermark: an event is folded only when
 * its seq exceeds it.
 * @param {Record<string, unknown>} doc
 * @param {string} sessionId
 * @returns {number}
 */
export function cursorOf(doc, sessionId) {
  if (!isPlainObject(doc?.cursor)) return -1
  const entry = doc.cursor[sessionId]
  const seq = isPlainObject(entry) ? entry.seq : entry
  return typeof seq === 'number' && Number.isInteger(seq) && seq >= 0 ? seq : -1
}

/**
 * Provider/model route carried by one log event, or `null` when the event is
 * not a route snapshot.
 *
 * Three host events carry the route; a session log keeps whichever the loop
 * wrote. The last one before an `assistant/message` is the best attribution we
 * can make, and the only one the recorded usage envelope itself does not hold.
 * @param {{ type?: unknown, data?: unknown }} event
 * @returns {{ provider: string, model: string } | null}
 */
export function routeFromEvent(event) {
  if (!isPlainObject(event)) return null
  const data = event.data
  if (!isPlainObject(data)) return null
  if (event.type === 'request/context') {
    // `RequestContext` = { provider, model, ... } — dsh-session/src/types.ts:260-269
    if (typeof data.provider !== 'string' && typeof data.model !== 'string') return null
    return { provider: safeKey(data.provider), model: safeKey(data.model) }
  }
  if (event.type === 'request/header') {
    // `EpochHeader.config: LlmCallConfig` — dsh-session/src/types.ts:246-257,
    // dsh-llm/src/call-config.ts:31-34
    const config = data.header?.config
    if (!isPlainObject(config)) return null
    return { provider: safeKey(config.provider), model: safeKey(config.model) }
  }
  if (event.type === 'model/selection') {
    // `ModelSelection` = { provider, model, reasoningEffort? } — dsh-agent/src/types.ts:167-174
    if (typeof data.provider !== 'string' && typeof data.model !== 'string') return null
    return { provider: safeKey(data.provider), model: safeKey(data.model) }
  }
  return null
}

/**
 * Local day key of one recorded event.
 * @param {unknown} time epoch milliseconds recorded on the event
 * @param {Date} fallback used when the event carries no usable timestamp
 * @returns {string}
 */
export function dayKeyOfEvent(time, fallback = new Date()) {
  const ms = typeof time === 'number' && Number.isFinite(time) && time > 0 ? time : fallback.getTime()
  const key = localDayKey(new Date(ms))
  return isLocalDayKey(key) ? key : localDayKey(fallback)
}

/**
 * Fold one already-attributed usage fact into the ledger.
 * @param {Record<string, unknown>} doc
 * @param {string} dayKey
 * @param {{ provider: string, model: string }} route
 * @param {ReturnType<typeof emptyBucket>} contribution
 */
export function addUsageFact(doc, dayKey, route, contribution, windowState) {
  if (!isLocalDayKey(dayKey)) return false
  const provider = safeKey(route?.provider)
  const model = safeKey(route?.model)
  let day = doc.days[dayKey]
  if (day === undefined) day = doc.days[dayKey] = Object.create(null)
  let models = day[provider]
  if (models === undefined) models = day[provider] = Object.create(null)
  let bucket = models[model]
  if (bucket === undefined) bucket = models[model] = emptyBucket()
  addBucket(bucket, contribution)
  if (windowState === 'peak' || windowState === 'offPeak') {
    const nested = isPlainObject(bucket[windowState]) ? bucket[windowState] : (bucket[windowState] = emptyBucket())
    addBucket(nested, contribution)
  }
  return true
}


/**
 * Fold a batch of session events into the ledger, in place.
 *
 * Idempotency rules, in order:
 * 1. Events before `fromIndex` are a fork-inherited prefix: the parent session
 *    already owns those facts, so they are skipped here (`inheritedEventCount`
 *    from `sessionQuery.readSession`, whose seed never republished on
 *    `session/event`).
 * 2. Route events run first and only move the attribution cursor.
 * 3. An `assistant/message` counts only when `data.usage` is present and its
 *    `seq` is strictly greater than the persisted per-session cursor.
 *
 * @param {Record<string, unknown>} doc
 * @param {{
 *   sessionId: unknown,
 *   events: readonly unknown[],
 *   fromIndex?: number,
 *   route?: { provider?: string, model?: string } | null,
 *   peakStateAt?: ((time: unknown) => 'peak' | 'offPeak' | null) | null,
 *   now?: Date,
 * }} input
 * @returns<{ counted: number, skipped: number, lastSeq: number, route: { provider: string, model: string } }>
 */
export function foldSessionEvents(doc, input) {
  const sessionId = safeSessionId(input.sessionId)
  /** @type {{ provider: string, model: string }} */
  let route = { provider: safeKey(input.route?.provider), model: safeKey(input.route?.model) }
  if (sessionId === null) return { counted: 0, skipped: 0, lastSeq: -1, route }
  const events = Array.isArray(input.events) ? input.events : []
  const fromIndex = Number.isInteger(input.fromIndex) && input.fromIndex > 0 ? input.fromIndex : 0
  const now = input.now instanceof Date ? input.now : new Date()
  const peakStateAt = typeof input.peakStateAt === 'function' ? input.peakStateAt : null
  const cursor = cursorOf(doc, sessionId)
  let counted = 0
  let skipped = 0
  let lastSeq = -1

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]
    if (!isPlainObject(event)) continue
    if (index < fromIndex) {
      skipped += 1
      continue
    }
    const nextRoute = routeFromEvent(event)
    if (nextRoute !== null) {
      route = nextRoute
      // Only the newest route wins. A replay re-reads the whole log, so writing
      // every historical route would leave a stale provider/model behind and
      // mis-attribute the next turn after a restart.
      const routeSeq = typeof event.seq === 'number' && Number.isInteger(event.seq) ? event.seq : -1
      const recorded = Number(doc.routes?.[sessionId]?.seq ?? -1)
      if (doc.routes !== undefined && routeSeq > recorded) {
        doc.routes[sessionId] = { provider: route.provider, model: route.model, seq: routeSeq }
      }
      continue
    }
    if (event.type !== 'assistant/message') continue
    const usage = normalizeUsage(event.data?.usage)
    if (usage === null) continue

    const seq = typeof event.seq === 'number' && Number.isInteger(event.seq) ? event.seq : -1
    // A high-water mark over folded usage seqs. A bounded sparse set cannot be
    // made correct here: real logs space usage facts far apart, so the mark would
    // never advance and every fact would land in the set; once the set is capped
    // the dropped entries are re-folded on the next cold replay, which doubles the
    // count. Undercounting a genuinely late seq is the safer failure.
    if (seq <= cursor || seq <= lastSeq) {
      // Already counted by an earlier replay/live batch: never fold twice.
      skipped += 1
      continue
    }
    const dayKey = dayKeyOfEvent(event.time, now)
    const windowState = peakStateAt === null ? null : peakStateAt(event.time)
    if (!addUsageFact(doc, dayKey, route, usage, windowState)) {
      skipped += 1
      continue
    }
    lastSeq = seq
    counted += 1
  }

  if (lastSeq > cursor) {
    doc.cursor[sessionId] = { seq: lastSeq, updatedAt: now.toISOString() }
  }
  return { counted, skipped, lastSeq: Math.max(lastSeq, cursor), route }
}

/**
 * Drop day buckets older than `retentionDays` local days.
 * @param {Record<string, unknown>} doc
 * @param {number} retentionDays
 * @param {Date} [now]
 * @returns {{ removed: number, kept: number, oldestKept: string | null }}
 */
export function pruneDays(doc, retentionDays, now = new Date()) {
  const days = isPlainObject(doc?.days) ? doc.days : {}
  const keys = Object.keys(days)
  if (!Number.isFinite(retentionDays) || retentionDays < 1) {
    return { removed: 0, kept: keys.length, oldestKept: null }
  }
  const span = Math.max(0, Math.trunc(retentionDays) - 1)
  const threshold = localDayKey(daysAgo(span))
  let removed = 0
  for (const key of keys) {
    if (!isLocalDayKey(key) || key < threshold) {
      delete days[key]
      removed += 1
    }
  }
  const kept = Object.keys(days).sort()
  return { removed, kept: kept.length, oldestKept: kept.length > 0 ? kept[0] : null }
}

/**
 * Local day keys that hold at least one counted call, newest last.
 * @param {Record<string, unknown>} doc
 * @returns {string[]}
 */
export function availableDayKeys(doc) {
  const days = isPlainObject(doc?.days) ? doc.days : {}
  return Object.keys(days)
    .filter((key) => isLocalDayKey(key))
    .sort()
}

/**
 * Provider rows of one day map, sorted by total tokens (then name).
 * @param {Record<string, unknown> | null | undefined} day
 * @returns {Array<{ provider: string, unknown: boolean, totals: ReturnType<typeof totalsOf>, models: Array<{ model: string, unknown: boolean, totals: ReturnType<typeof totalsOf> }> }>}
 */
export function providerSummaries(day) {
  if (!isPlainObject(day)) return []
  const rows = []
  for (const [providerName, models] of Object.entries(day)) {
    if (!isPlainObject(models)) continue
    const provider = safeKey(providerName)
    const modelRows = []
    const buckets = []
    for (const [modelName, bucket] of Object.entries(models)) {
      if (!isPlainObject(bucket)) continue
      const model = safeKey(modelName)
      const totals = totalsOf(bucket)
      buckets.push(bucket)
      modelRows.push({ model, unknown: model === UNKNOWN_KEY, totals })
    }
    if (modelRows.length === 0) continue
    modelRows.sort((left, right) => right.totals.totalTokens - left.totals.totalTokens || left.model.localeCompare(right.model))
    rows.push({
      provider,
      unknown: provider === UNKNOWN_KEY,
      totals: totalsOf(sumBuckets(buckets)),
      models: modelRows,
    })
  }
  rows.sort((left, right) => right.totals.totalTokens - left.totals.totalTokens || left.provider.localeCompare(right.provider))
  return rows
}

/**
 * Day totals plus provider/model distribution for one local day.
 * @param {Record<string, unknown>} doc
 * @param {string} date
 * @returns<{
 *   date: string,
 *   totals: ReturnType<typeof totalsOf>,
 *   providers: ReturnType<typeof providerSummaries>,
 *   hasData: boolean,
 * }>
 */
export function dayView(doc, date) {
  const days = isPlainObject(doc?.days) ? doc.days : {}
  const day = isLocalDayKey(date) && isPlainObject(days[date]) ? days[date] : null
  const providers = providerSummaries(day)
  const totals = providers.length === 0
    ? zeroTotals()
    : sumTotals(providers.map((row) => row.totals))
  return { date, totals, providers, hasData: totals.calls > 0 }
}

/**
 * Cache hit rate over the routes that actually report cache activity.
 *
 * `cacheRead / billedInput` over the whole day mixes two different things: a
 * route with prompt caching (99% reads) and a relay that reports no cache fields
 * at all (0 reads). Summing them answers "what fraction of all input was a
 * cache read", which understates the caching that exists. This splits the two:
 * the rate covers only routes that reported any cache read or write, and the
 * excluded input is reported so nothing is hidden.
 * @param {Array<{ totals: ReturnType<typeof totalsOf> }>} providers
 * @returns<{{ hitRate: number | null, billedInput: number, cacheRead: number, excludedRoutes: number, excludedInput: number }}>
 */
export function cacheEfficiency(providers) {
  let billedInput = 0
  let cacheRead = 0
  let excludedRoutes = 0
  let excludedInput = 0
  for (const row of Array.isArray(providers) ? providers : []) {
    const totals = row?.totals
    if (!isPlainObject(totals)) continue
    const input = Number(totals.uncachedInputTokens ?? 0)
    const read = Number(totals.cacheReadTokens ?? 0)
    const write = Number(totals.cacheWriteTokens ?? 0)
    const billed = input + read + write
    if (billed <= 0) continue
    if (read > 0 || write > 0) {
      billedInput += billed
      cacheRead += read
    } else {
      excludedRoutes += 1
      excludedInput += input
    }
  }
  return {
    hitRate: billedInput > 0 ? cacheRead / billedInput : null,
    billedInput,
    cacheRead,
    excludedRoutes,
    excludedInput,
  }
}

/**
 * Sum already-projected totals objects. Projected totals spell the uncached
 * input `uncachedInputTokens`, so they cannot be summed as raw buckets.
 * @param {Array<ReturnType<typeof totalsOf> | null | undefined>} list
 * @returns {ReturnType<typeof totalsOf>}
 */
export function sumTotals(list) {
  const total = emptyBucket()
  for (const entry of list) {
    if (!isPlainObject(entry)) continue
    addBucket(total, {
      inputTokens: entry.uncachedInputTokens ?? entry.inputTokens,
      outputTokens: entry.outputTokens,
      cacheReadTokens: entry.cacheReadTokens,
      cacheWriteTokens: entry.cacheWriteTokens,
      reasoningTokens: entry.reasoningTokens,
      calls: entry.calls,
    })
    // A projected total carries its split as projected buckets; rebuild the raw
    // buckets so the merged result can be priced per window.
    for (const window of ['peak', 'offPeak']) {
      const part = isPlainObject(entry.split) ? entry.split[window] : undefined
      if (!isPlainObject(part)) continue
      const nested = isPlainObject(total[window]) ? total[window] : (total[window] = emptyBucket())
      addBucket(nested, {
        inputTokens: part.uncachedInputTokens ?? 0,
        outputTokens: part.outputTokens,
        cacheReadTokens: part.cacheReadTokens,
        cacheWriteTokens: part.cacheWriteTokens,
        reasoningTokens: part.reasoningTokens,
        calls: part.calls,
      })
    }
  }
  return totalsOf(total)
}

/**
 * Window view over several days: totals, provider/model distribution and one
 * entry per local day (zero-filled inside the window, which is a real "no
 * usage recorded" statement for a day inside the retention window).
 * @param {Record<string, unknown>} doc
 * @param {string} from
 * @param {string} to
 * @returns<{
 *   from: string,
 *   to: string,
 *   totals: ReturnType<typeof totalsOf>,
 *   providers: ReturnType<typeof providerSummaries>,
 *   days: Array<{ date: string, totals: ReturnType<typeof totalsOf> }>,
 *   daysWithData: number,
 * }>
 */
export function rangeView(doc, from, to) {
  const days = isPlainObject(doc?.days) ? doc.days : {}
  const all = availableDayKeys(doc)
  const inRange = all.filter((key) => key >= from && key <= to)
  const merged = Object.create(null)
  for (const key of inRange) {
    const day = days[key]
    if (!isPlainObject(day)) continue
    for (const [providerName, models] of Object.entries(day)) {
      if (!isPlainObject(models)) continue
      const provider = safeKey(providerName)
      const target = merged[provider] ?? (merged[provider] = Object.create(null))
      for (const [modelName, bucket] of Object.entries(models)) {
        if (!isPlainObject(bucket)) continue
        const model = safeKey(modelName)
        const cell = target[model] ?? (target[model] = emptyBucket())
        addBucket(cell, bucket)
      }
    }
  }
  const providers = providerSummaries(merged)
  const totals = providers.length === 0 ? zeroTotals() : sumTotals(providers.map((row) => row.totals))
  const series = []
  for (const key of all) {
    if (key < from || key > to) continue
    series.push({ date: key, totals: dayTotals(days[key]) })
  }
  return { from, to, totals, providers, days: series, daysWithData: inRange.length }
}

/**
 * Totals of one day bucket map.
 * @param {Record<string, unknown> | undefined} day
 * @returns {ReturnType<typeof totalsOf>}
 */
function dayTotals(day) {
  if (!isPlainObject(day)) return zeroTotals()
  const buckets = []
  for (const models of Object.values(day)) {
    if (!isPlainObject(models)) continue
    for (const bucket of Object.values(models)) if (isPlainObject(bucket)) buckets.push(bucket)
  }
  return buckets.length === 0 ? zeroTotals() : totalsOf(sumBuckets(buckets))
}


/**
 * Model-first rollup across providers: one row per model with the providers that
 * used it. Models are grouped by their exact key (route attribution keeps
 * `deepseek-v4.1-flash` and `deepseek/deepseek-v4.1-flash` apart; merging them
 * would invent an alias the host never recorded).
 * @param {ReturnType<typeof providerSummaries>} providers
 * @returns {Array<{ model: string, unknown: boolean, totals: ReturnType<typeof totalsOf>, providers: Array<{ provider: string, totals: ReturnType<typeof totalsOf> }> }>}
 */
export function modelSummaries(providers) {
  /** @type {Map<string, { model: string, unknown: boolean, buckets: Array<Record<string, unknown>>, providers: Array<{ provider: string, totals: ReturnType<typeof totalsOf> }> }>} */
  const byModel = new Map()
  for (const row of Array.isArray(providers) ? providers : []) {
    if (!isPlainObject(row) || !Array.isArray(row.models)) continue
    for (const model of row.models) {
      if (!isPlainObject(model) || !isPlainObject(model.totals)) continue
      const entry = byModel.get(model.model) ?? { model: model.model, unknown: model.unknown === true, bucketTotals: [], providers: [] }
      entry.providers.push({ provider: row.provider, totals: model.totals })
      entry.bucketTotals.push(model.totals)
      byModel.set(model.model, entry)
    }
  }
  const rows = []
  for (const entry of byModel.values()) {
    entry.providers.sort((left, right) => right.totals.totalTokens - left.totals.totalTokens || left.provider.localeCompare(right.provider))
    rows.push({
      model: entry.model,
      unknown: entry.unknown,
      totals: sumTotals(entry.bucketTotals),
      providers: entry.providers,
    })
  }
  rows.sort((left, right) => right.totals.totalTokens - left.totals.totalTokens || left.model.localeCompare(right.model))
  return rows
}

/**
 * One price entry, already validated by the config layer. Amounts are per
 * million tokens in the entry's currency.
 * @typedef {{ model: string, provider?: string, currency: string, input: number, output: number, cacheRead: number, cacheWrite: number }} UsagePrice
 */

/**
 * Find the price for one provider/model pair: an exact provider match wins over a
 * model-only entry, so a cheaper relay can be priced separately.
 * @param {ReadonlyArray<UsagePrice>} prices
 * @param {string} provider
 * @param {string} model
 * @returns {UsagePrice | null}
 */
export function priceFor(prices, provider, model) {
  let modelOnly = null
  for (const price of Array.isArray(prices) ? prices : []) {
    if (!isPlainObject(price) || price.model !== model) continue
    if (typeof price.provider === 'string' && price.provider.length > 0) {
      if (price.provider === provider) return /** @type {UsagePrice} */ (price)
      continue
    }
    if (modelOnly === null) modelOnly = /** @type {UsagePrice} */ (price)
  }
  return modelOnly
}

/**
 * Build the price lookup used by every cost path: an exact provider/model (or
 * model-only) entry wins, then the optional family fallback. Keeping one
 * resolver means the panel and the chip can never disagree about a price.
 * @param {ReadonlyArray<UsagePrice>} prices
 * @param {((provider: string, model: string) => UsagePrice | null) | null} [fallback]
 * @returns {(provider: string, model: string) => UsagePrice | null}
 */
export function priceResolver(prices, fallback = null) {
  const exactList = Array.isArray(prices) ? prices : []
  return (provider, model) => {
    const exact = priceFor(exactList, provider, model)
    if (exact !== null) return exact
    return typeof fallback === 'function' ? fallback(provider, model) : null
  }
}

/**
 * Cost of one bucket under one price. Unsourced/unknown buckets return null so a
 * total never silently understates the spend.
 * @param {{ uncachedInputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number }} totals
 * @param {UsagePrice | null} price
 * @returns {number | null}
 */
export function costOf(totals, price) {
  if (price === null) return null
  if (!isPlainObject(totals)) return null
  const input = Number(totals.uncachedInputTokens ?? 0)
  const output = Number(totals.outputTokens ?? 0)
  const read = Number(totals.cacheReadTokens ?? 0)
  const write = Number(totals.cacheWriteTokens ?? 0)
  // A source that omits a cache price falls back to the input rate, which is
  // the documented default for both the config list and loaded tables.
  const cacheRead = Number.isFinite(price.cacheRead) ? price.cacheRead : price.input
  const cacheWrite = Number.isFinite(price.cacheWrite) ? price.cacheWrite : price.input
  const amount = (input * price.input + output * price.output + read * cacheRead + write * cacheWrite) / 1_000_000
  return Number.isFinite(amount) ? Math.round(amount * 1e6) / 1e6 : null
}

/**
 * Cost split by the four disjoint token buckets, with the cache-hit share the
 * cost is dominated by. The buckets are disjoint by the host's own contract
 * (`TokenUsageProjection`), so a cache hit is never billed twice.
 * @param {ReturnType<typeof totalsOf>} totals
 * @param {UsagePrice | null} price
 * @returns<{
 *   input: { tokens: number, rate: number, amount: number },
 *   output: { tokens: number, rate: number, amount: number },
 *   cacheRead: { tokens: number, rate: number, amount: number },
 *   cacheWrite: { tokens: number, rate: number, amount: number },
 *   amount: number,
 *   cacheHitRate: number | null,
 * } | null>
 */
export function costBreakdown(totals, price, offPeakRatio) {
  if (price === null || !isPlainObject(totals)) return null
  // 峰谷拆分存在时，四桶按各自窗口的单价计，而不是全按峰时。
  const split = totals.split
  const peak = split?.peak ?? null
  const offPeak = split?.offPeak ?? null
  const hasSplit = peak !== null || offPeak !== null
  const input = Number(totals.uncachedInputTokens ?? 0)
  const output = Number(totals.outputTokens ?? 0)
  const read = Number(totals.cacheReadTokens ?? 0)
  const write = Number(totals.cacheWriteTokens ?? 0)
  const cacheReadRate = Number.isFinite(price.cacheRead) ? price.cacheRead : price.input
  const cacheWriteRate = Number.isFinite(price.cacheWrite) ? price.cacheWrite : price.input
  // 有拆分时，峰段按原价、谷段按折扣价，未分类部分按原价兜底。
  const offScale = offPeakRatio !== undefined && offPeakRatio > 0 && offPeakRatio <= 1 ? offPeakRatio : 1
  const line = (tokens, rate) => ({ tokens, rate, amount: Math.round(((tokens * rate) / 1_000_000) * 1e6) / 1e6 })
  const parts = {
    input: line(input, price.input * (hasSplit ? ((peak?.uncachedInputTokens ?? 0) + Math.max(0, input - (peak?.uncachedInputTokens ?? 0) - (offPeak?.uncachedInputTokens ?? 0))) / Math.max(input, 1) + (offPeak?.uncachedInputTokens ?? 0) * offScale / Math.max(input, 1) : 1)),
    output: line(output, price.output * (hasSplit ? ((peak?.outputTokens ?? 0) + Math.max(0, output - (peak?.outputTokens ?? 0) - (offPeak?.outputTokens ?? 0))) / Math.max(output, 1) + (offPeak?.outputTokens ?? 0) * offScale / Math.max(output, 1) : 1)),
    cacheRead: line(read, cacheReadRate * (hasSplit ? ((peak?.cacheReadTokens ?? 0) + Math.max(0, read - (peak?.cacheReadTokens ?? 0) - (offPeak?.cacheReadTokens ?? 0))) / Math.max(read, 1) + (offPeak?.cacheReadTokens ?? 0) * offScale / Math.max(read, 1) : 1)),
    cacheWrite: line(write, cacheWriteRate * (hasSplit ? ((peak?.cacheWriteTokens ?? 0) + Math.max(0, write - (peak?.cacheWriteTokens ?? 0) - (offPeak?.cacheWriteTokens ?? 0))) / Math.max(write, 1) + (offPeak?.cacheWriteTokens ?? 0) * offScale / Math.max(write, 1) : 1)),
  }
  const amount = Math.round((parts.input.amount + parts.output.amount + parts.cacheRead.amount + parts.cacheWrite.amount) * 1e6) / 1e6
  const billedInput = input + read + write
  return { ...parts, amount, cacheHitRate: billedInput > 0 ? read / billedInput : null }
}

/**
 * Price scaled for the off-peak window: every component is multiplied by the
 * configured ratio (DeepSeek's off-peak rate is exactly half its peak rate).
 * @param {UsagePrice} price
 * @param {number} ratio
 * @returns {UsagePrice}
 */
/**
 * Whether a resolved price participates in DeepSeek's off-peak discount. The
 * built-in DeepSeek rows carry `offPeakRatio`; a configured row opts in by
 * declaring one. Everything else is billed at its own rate all day, because the
 * window is DeepSeek's billing schedule, not a general time-of-day discount.
 * @param {any} price
 * @returns {boolean}
 */
export function offPeakEligible(price) {
  if (price === null || typeof price !== 'object') return false
  if (price.offPeak === true) return true
  return typeof price.offPeakRatio === 'number' && price.offPeakRatio > 0 && price.offPeakRatio <= 1
}

/**
 * The ratio actually applied to one eligible price: the value declared on the
 * price when present, otherwise the deployment-wide default. A price that only
 * declares `offPeak: true` takes the default.
 * @param {any} price
 * @param {number} fallback
 * @returns {number}
 */
export function offPeakRatioFor(price, fallback) {
  if (price !== null && typeof price === 'object' && typeof price.offPeakRatio === 'number' && price.offPeakRatio > 0 && price.offPeakRatio <= 1) {
    return price.offPeakRatio
  }
  return fallback
}

export function offPeakPrice(price, ratio) {
  const scale = Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : 0.5
  const scaled = { ...price, input: price.input * scale, output: price.output * scale }
  if (Number.isFinite(price.cacheRead)) scaled.cacheRead = price.cacheRead * scale
  if (Number.isFinite(price.cacheWrite)) scaled.cacheWrite = price.cacheWrite * scale
  return scaled
}

/**
 * Cost of one bucket under a peak price, pricing the recorded peak and off-peak
 * halves separately when the bucket carries the split. Returns the method too:
 * `split` means every token was classified by its event time, `flat` means the
 * bucket predates the split and only a single-price estimate is possible.
 * @param {ReturnType<typeof totalsOf>} totals
 * @param {UsagePrice | null} price
 * @param {number} [offPeakRatio]
 * @returns {{ amount: number | null, method: 'split' | 'flat', offPeakShare: number | null }}
 */
export function costOfSplit(totals, price, offPeakRatio = 0.5) {
  if (price === null || !isPlainObject(totals)) return { amount: null, method: 'flat', offPeakShare: null, classifiedShare: null }
  const peak = totals.split?.peak ?? null
  const offPeak = totals.split?.offPeak ?? null
  if (peak === null && offPeak === null) {
    return { amount: costOf(totals, price), method: 'flat', offPeakShare: null, classifiedShare: null }
  }
  const peakAmount = peak === null ? 0 : (costOf(peak, price) ?? 0)
  const offAmount = offPeak === null ? 0 : (costOf(offPeak, offPeakPrice(price, offPeakRatio)) ?? 0)
  // A bucket can carry the split for only part of its tokens: events folded
  // before the split existed (or by an older version) have no window. Billing
  // just the classified part silently undercharges the rest, so the remainder is
  // priced at the peak rate as well.
  const remainder = {
    uncachedInputTokens: Math.max(0, Number(totals.uncachedInputTokens ?? 0) - Number(peak?.uncachedInputTokens ?? 0) - Number(offPeak?.uncachedInputTokens ?? 0)),
    outputTokens: Math.max(0, Number(totals.outputTokens ?? 0) - Number(peak?.outputTokens ?? 0) - Number(offPeak?.outputTokens ?? 0)),
    cacheReadTokens: Math.max(0, Number(totals.cacheReadTokens ?? 0) - Number(peak?.cacheReadTokens ?? 0) - Number(offPeak?.cacheReadTokens ?? 0)),
    cacheWriteTokens: Math.max(0, Number(totals.cacheWriteTokens ?? 0) - Number(peak?.cacheWriteTokens ?? 0) - Number(offPeak?.cacheWriteTokens ?? 0)),
    calls: 0,
  }
  const remainderAmount = costOf(remainder, price) ?? 0
  const total = Number(totals.totalTokens ?? 0)
  const classifiedTokens = Number(peak?.totalTokens ?? 0) + Number(offPeak?.totalTokens ?? 0)
  const offTokens = Number(offPeak?.totalTokens ?? 0)
  return {
    amount: Math.round((peakAmount + offAmount + remainderAmount) * 1e6) / 1e6,
    method: classifiedTokens >= total ? 'split' : 'partial',
    offPeakShare: total > 0 ? offTokens / total : null,
    classifiedShare: total > 0 ? Math.min(1, classifiedTokens / total) : null,
  }
}

/**
 * Attach cost and currency to provider rows (and their model rows) in place-safe
 * copies. `unpriced` lists the rows with no configured price so the page can say
 * what is missing instead of showing an incomplete total as if it were complete.
 * @param {ReturnType<typeof providerSummaries>} providers
 * @param {ReadonlyArray<UsagePrice>} prices
 * @returns<{
 *   providers: Array<ReturnType<typeof providerSummaries>[number] & { cost: number | null, currency: string | null, models: Array<{ model: string, unknown: boolean, totals: ReturnType<typeof totalsOf>, cost: number | null, currency: string | null }> }>,
 *   unpriced: Array<{ provider: string, model: string }>,
 *   cost: number | null,
 *   currencies: string[],
 * }>
 */
export function costRows(providers, prices, offPeakRatio = 0.5, fallback = null) {
  const amountByCurrency = new Map()
  const unpriced = []
  // Sum of the per-model bucket breakdowns, so the panel can explain a total
  // instead of only asserting it.
  const breakdownTotal = {
    input: { tokens: 0, rate: 0, amount: 0 },
    output: { tokens: 0, rate: 0, amount: 0 },
    cacheRead: { tokens: 0, rate: 0, amount: 0 },
    cacheWrite: { tokens: 0, rate: 0, amount: 0 },
  }
  const resolve = priceResolver(prices, fallback)
  const rows = (Array.isArray(providers) ? providers : []).map((row) => {
    const models = row.models.map((modelRow) => {
      const price = resolve(row.provider, modelRow.model)
      // 谷时折扣只属于声明了谷时的价格（内置 DeepSeek 价带 offPeakRatio，
      // 配置里显式写了也算）。其他供应商按原价计，拆解与总价用同一个比例。
      const ratio = offPeakEligible(price) ? offPeakRatioFor(price, offPeakRatio) : 1
      const priced = costOfSplit(modelRow.totals, price, ratio)
      const cost = priced.amount
      const parts = costBreakdown(modelRow.totals, price, ratio)
      if (parts !== null) {
        for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
          breakdownTotal[key].tokens += parts[key].tokens
          breakdownTotal[key].amount += parts[key].amount
        }
      }
      if (cost === null) unpriced.push({ provider: row.provider, model: modelRow.model })
      else amountByCurrency.set(price.currency, (amountByCurrency.get(price.currency) ?? 0) + cost)
      return {
        ...modelRow,
        cost,
        currency: price === null ? null : price.currency,
        costMethod: priced.method,
        offPeakShare: priced.offPeakShare,
        classifiedShare: priced.classifiedShare,
      }
    })
    const modelCosts = models.filter((entry) => entry.cost !== null)
    const rowCurrencies = [...new Set(modelCosts.map((entry) => entry.currency))]
    return {
      ...row,
      // Amounts in different currencies are not addable: report the per-model
      // costs and leave the total null instead of summing across currencies.
      cost: modelCosts.length === 0 || rowCurrencies.length > 1
        ? null
        : modelCosts.reduce((sum, entry) => sum + Number(entry.cost), 0),
      currency: rowCurrencies.length === 1 ? rowCurrencies[0] : null,
      currencies: rowCurrencies,
      models,
    }
  })
  const currencies = [...amountByCurrency.keys()].sort()
  const billedInput = breakdownTotal.input.tokens + breakdownTotal.cacheRead.tokens + breakdownTotal.cacheWrite.tokens
  // One blended rate per bucket, derived from the summed amounts: a per-model
  // rate copied onto an aggregate token count would not explain that amount.
  const blended = (key) => (breakdownTotal[key].tokens > 0
    ? (breakdownTotal[key].amount * 1_000_000) / breakdownTotal[key].tokens
    : 0)
  const breakdown = {
    input: { ...breakdownTotal.input, rate: blended('input') },
    output: { ...breakdownTotal.output, rate: blended('output') },
    cacheRead: { ...breakdownTotal.cacheRead, rate: blended('cacheRead') },
    cacheWrite: { ...breakdownTotal.cacheWrite, rate: blended('cacheWrite') },
    amount: Math.round((breakdownTotal.input.amount + breakdownTotal.output.amount + breakdownTotal.cacheRead.amount + breakdownTotal.cacheWrite.amount) * 1e6) / 1e6,
    cacheHitRate: billedInput > 0 ? breakdownTotal.cacheRead.tokens / billedInput : null,
  }
  // The breakdown sums model amounts across the whole list, so it inherits the
  // same rule as the total: two currencies cannot be added, and printing a
  // combined bucket amount would show a figure in no currency at all.
  // One currency is the only case where a single total and one bucket breakdown
  // are meaningful. No currency means nothing was priced, which is "unknown",
  // not "free"; more than one cannot be added at all.
  const single = currencies.length === 1
  return {
    providers: rows,
    unpriced,
    cost: single ? Math.round((amountByCurrency.get(currencies[0]) ?? 0) * 1e6) / 1e6 : null,
    currencies,
    breakdown: single ? breakdown : null,
    mixedCurrency: currencies.length > 1,
  }
}

/**
 * Shape provider rows for the CSS bar chart: `share` is relative to the largest
 * provider (bar width), and each model's `share` is relative to its provider
 * (segment width inside that bar).
 * @param {ReturnType<typeof providerSummaries>} providers
 * @param {{ maxProviders?: number, maxModels?: number }} [options]
 * @returns<{
 *   rows: Array<ReturnType<typeof providerSummaries>[number] & { share: number, models: Array<{ model: string, unknown: boolean, totals: ReturnType<typeof totalsOf>, share: number }>, truncatedModels: boolean }>,
 *   truncated: boolean,
 *   totalProviders: number,
 * }>
 */
export function chartRows(providers, options = {}) {
  const maxProviders = Math.max(1, Math.trunc(options.maxProviders ?? MAX_CHART_PROVIDERS))
  const maxModels = Math.max(1, Math.trunc(options.maxModels ?? MAX_CHART_MODELS))
  let maxProviderTotal = 0
  for (const row of providers) maxProviderTotal = Math.max(maxProviderTotal, row.totals.totalTokens)
  const rows = providers.slice(0, maxProviders).map((row) => {
    const providerTotal = row.totals.totalTokens
    return {
      provider: row.provider,
      unknown: row.unknown,
      totals: row.totals,
      share: maxProviderTotal > 0 ? providerTotal / maxProviderTotal : 0,
      truncatedModels: row.models.length > maxModels,
      models: row.models.slice(0, maxModels).map((model) => ({
        model: model.model,
        unknown: model.unknown,
        totals: model.totals,
        share: providerTotal > 0 ? model.totals.totalTokens / providerTotal : 0,
      })),
    }
  })
  return { rows, truncated: providers.length > maxProviders, totalProviders: providers.length }
}

/** Ledger-wide counters used by the summary, the diagnostics page and `/health`. */
export function ledgerStats(doc) {
  const days = availableDayKeys(doc)
  let calls = 0
  let totalTokens = 0
  for (const key of days) {
    const view = dayView(doc, key)
    calls += view.totals.calls
    totalTokens += view.totals.totalTokens
  }
  return {
    dayCount: days.length,
    firstDay: days.length > 0 ? days[0] : null,
    lastDay: days.length > 0 ? days[days.length - 1] : null,
    cursorSessions: Object.keys(isPlainObject(doc?.cursor) ? doc.cursor : {}).length,
    calls,
    totalTokens,
  }
}

/** @param {string} date @returns {string} */
export function shiftDay(date, offset) {
  const [year, month, day] = date.split('-').map(Number)
  const shifted = new Date(year, month - 1, day + offset)
  return localDayKey(shifted)
}

/**
 * Inclusive local-day window of `length` days ending at `end`.
 * @param {string} end
 * @param {number} length
 * @returns {{ from: string, to: string, days: number }}
 */
export function dayWindow(end, length) {
  const clamp = Math.max(1, Math.trunc(length))
  const from = shiftDay(end, -(clamp - 1))
  return { from, to: end, days: clamp }
}
