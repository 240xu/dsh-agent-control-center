/**
 * D · Usage — real token accounting from recorded model calls.
 *
 * Collection is a durable, idempotent ledger keyed by `session.id + event.seq`:
 * - cold start replays recorded sessions (`sessionQuery.listSessions` +
 *   `readSession`) inside the configured day/session window;
 * - `ctx.on('session/event', (session, event) => …)` appends live facts
 *   (`event` has no session id; the id comes from `session.id`, and the event
 *   body carries `data` — unlike `listEvents()` records, which do not);
 * - `usage.recompute` rebuilds the whole ledger under the storage lock.
 *
 * The fold itself lives in `lib/core/usage-ledger.js`; this file only owns host
 * services, scheduling, persistence and the HTTP surface.
 *
 * @module dsh-agent-control-center/modules/usage
 */
import { writeJsonAtomic } from '../core/atomic.js'
import {
  availableDayKeys,
  chartRows,
  costOf,
  cacheEfficiency,
  costOfSplit,
  costRows,
  offPeakEligible,
  offPeakPrice,
  offPeakRatioFor,
  modelSummaries,
  priceResolver,
  dayView,
  dayWindow,
  shiftDay,
  foldSessionEvents,
  ledgerStats,
  pruneDays,
  rangeView,
  routeFromEvent,
  sanitizeLedger,
  emptyLedgerDoc,
  normalizeUsage,
  totalsOf,
} from '../core/usage-ledger.js'
import { peakState, DEFAULT_PEAK_WINDOWS } from '../core/peak-window.js'
import { builtinPriceFor, loadPriceTable, normalizeModelId, normalizePriceOverrides, resolvePrices } from '../core/price-table.js'
import { listSessionsBounded } from '../core/session-list.js'

/** Cursor writes are batched: live events are coalesced for this long. */
const FLUSH_DEBOUNCE_MS = 250
/** Sessions folded per ledger transaction during a replay. */
const REPLAY_CHUNK_SESSIONS = 16
/**
 * Concurrent host reads during a replay; each one may parse a multi-megabyte log.
 * Measured on a 4-core host with the real corpus: 4 readers were slower than 1
 * (JSON parsing of large logs thrashes), 2 is the practical compromise.
 */
const REPLAY_READ_CONCURRENCY = 2
/** How long one page read waits for the first replay before answering `pending`. */
const FIRST_PASS_BUDGET_MS = 750
/**
 * A pass reads at most `usageReplaySessions` logs, so a larger corpus needs a few
 * passes to cover the window. Continuing in the background right away means one
 * start finishes the job instead of requiring several restarts.
 */
const BACKFILL_DELAY_MS = 1_200
const MAX_BACKFILL_PASSES = 8
/**
 * Largest session log one replay reads. The corpus holds a 131 MiB session; reading
 * it buffers hundreds of megabytes and stalls the pass for tens of seconds, so the
 * replay stops at the same size the Sessions detail page refuses to scan. Skipped
 * sessions are counted and reported — never silently dropped from the totals.
 */
/** Fallback when neither the profile config nor the page's setting provides one. */
const DEFAULT_MAX_LOG_BYTES = 128 * 1024 * 1024
/** Hard cap on buffered live events while a write is failing. */
const MAX_PENDING_EVENTS = 5000
/** How often the `usageEnabled` setting is re-read from `state.json`. */
const ENABLED_TTL_MS = 5000
/** How long `usage.today` may answer from memory; the chip polls once a minute. */
const TODAY_TTL_MS = 90_000

/** @param {unknown} value @param {number} min @param {number} max @param {number} fallback */
function clampInt(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

/**
 * Inclusive number of calendar days between two local day keys.
 * @param {string} from
 * @param {string} to
 * @returns {number}
 */
function windowLength(from, to) {
  const span = (Date.parse(`${to}T00:00:00`) - Date.parse(`${from}T00:00:00`)) / 86_400_000
  return Number.isFinite(span) ? Math.max(1, Math.round(span) + 1) : 1
}

/** @param {Date} date @returns {Date} */
function startOfLocalDay(date) {
  const copy = new Date(date.getTime())
  copy.setHours(0, 0, 0, 0)
  return copy
}

/**
 * @param {Record<string, any>} core
 */
export default function createModule(core) {
  /** @type {{ day: string, at: number, value: Record<string, unknown> } | null} */
  let todayCache = null
  /** Short memo + single-flight map for `usage.records` so concurrent readers share one log scan. */
  const recordsMemo = new Map()
  const recordsInflight = new Map()
  const RECORDS_MEMO_TTL_MS = 15_000
  const RECORDS_MEMO_MAX = 8
  const { util, storage, config } = core
  const log = core.log ?? { info() {}, warn() {}, error() {} }

  const moduleStartedAt = new Date()
  /** @type {Map<string, { provider: string, model: string }>} */
  const routes = new Map()
  /** @type {Map<string, Array<Record<string, unknown>>>} */
  let pending = new Map()
  /** @type {NodeJS.Timeout | null} */
  let flushTimer = null
  /** @type {Promise<unknown>} */
  let flushChain = Promise.resolve()
  /** @type {Promise<unknown> | null} */
  let replayPromise = null
  /** Progress of the replay in flight: `{ total, scanned, startedAt, mode }`. */
  let replayProgress = null
  /** Result of the last replay; drives the backlog follow-up. */
  let lastReplayResult = null
  let backfillTimer = null
  let backfillPasses = 0
  /** @type {Promise<unknown>} */
  let recomputeChain = Promise.resolve()
  let lastReplayAtMs = 0
  let liveAvailable = false
  let disposed = false
  let enabledCache = { value: true, at: 0, loaded: false }

  /** @param {string} name */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  function retentionDays() {
    return clampInt(config.usageRetentionDays, 7, 730, 180)
  }

  function replayDays() {
    return clampInt(config.usageReplayDays, 1, 365, 30)
  }

  function replaySessionLimit() {
    return clampInt(config.usageReplaySessions, 1, 2000, 200)
  }

  /**
   * Largest session log the replay will read: `core.config.usageMaxLogBytes`
   * already carries the configOverrides override applied by `core`.
   * @returns {Promise<number>}
   */
  async function maxLogBytes() {
    const configured = core.config?.usageMaxLogBytes
    return typeof configured === 'number' && Number.isInteger(configured) && configured >= 1024 * 1024 ? configured : DEFAULT_MAX_LOG_BYTES
  }

  function limitsView() {
    const overrides = typeof core.getConfigOverrides === 'function' ? core.getConfigOverrides() : {}
    const hasOverride = Object.prototype.hasOwnProperty.call(overrides, 'usageMaxLogBytes')
    const explicit = core.explicitConfigKeys instanceof Set && core.explicitConfigKeys.has('usageMaxLogBytes')
    const value = core.config?.usageMaxLogBytes
    const effective = typeof value === 'number' && Number.isInteger(value) ? value : DEFAULT_MAX_LOG_BYTES
    const defaultConfig = core.rawConfig?.usageMaxLogBytes ?? DEFAULT_MAX_LOG_BYTES
    return {
      maxLogBytes: effective,
      source: hasOverride ? 'state' : (explicit ? 'config' : 'default'),
      defaultMaxLogBytes: DEFAULT_MAX_LOG_BYTES,
      configuredMaxLogBytes: defaultConfig,
      overrideCap: hasOverride ? effective : null,
    }
  }

  async function applyUsageMaxLogBytes(nextBytes) {
    const entries = {}
    const reset = []
    if (nextBytes === null) reset.push('usageMaxLogBytes')
    else entries.usageMaxLogBytes = nextBytes
    let merged = { ...(typeof core.getConfigOverrides === 'function' ? core.getConfigOverrides() : {}) }
    for (const k of reset) delete merged[k]
    Object.assign(merged, entries)
    await core.storage.updateState((draft) => {
      const settings = draft.settings !== null && typeof draft.settings === 'object' ? draft.settings : {}
      settings.configOverrides = { ...(settings.configOverrides && typeof settings.configOverrides === 'object' ? settings.configOverrides : {}), ...entries }
      for (const k of reset) delete settings.configOverrides[k]
      delete settings.limits
      draft.settings = settings
      return draft
    })
    if (typeof core.applyConfigOverrides === 'function') core.applyConfigOverrides(merged)
    todayCache = null
  }

  /** History replay needs both a session list and per-session event bodies. */
  /**
   * What the host can say about a stored log without reading it: its size, to keep
   * the replay away from multi-hundred-megabyte files, and its opaque revision, to
   * skip a log that has not changed since the last fold. Without this capability
   * every candidate is read and only the runtime cost changes.
   * @returns {Promise<Map<string, { sizeBytes: number | null, revision: string | null }>>}
   */
  async function sessionSnapshots() {
    /** @type {Map<string, { sizeBytes: number | null, revision: string | null }>} */
    const snapshotsById = new Map()
    const persistence = service('sessionPersistence')
    if (persistence === undefined || typeof persistence.list !== 'function') return snapshotsById
    try {
      const snapshots = await persistence.list()
      for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
        const id = typeof snapshot?.header?.id === 'string' ? snapshot.header.id : null
        if (id === null) continue
        const sizeBytes = typeof snapshot?.sizeBytes === 'number' && Number.isFinite(snapshot.sizeBytes) ? snapshot.sizeBytes : null
        const revision = typeof snapshot?.revision === 'string' && snapshot.revision.length > 0 ? snapshot.revision : null
        snapshotsById.set(id, { sizeBytes, revision })
      }
    } catch (error) {
      log.warn(`读取会话快照失败：${String(error?.message ?? error)}`)
    }
    return snapshotsById
  }

  function replayCapability() {
    const sessionQuery = service('sessionQuery')
    const has = (name) => typeof sessionQuery?.[name] === 'function'
    const missing = ['listSessions', 'readSession'].filter((name) => !has(name))
    return {
      available: missing.length === 0,
      service: sessionQuery,
      reason:
        missing.length === 0
          ? ''
          : `${sessionQuery === undefined ? '宿主未提供 sessionQuery 服务' : `宿主 sessionQuery 缺少 ${missing.join('/')}`}（无法回放历史用量，只统计插件启用之后的调用）`,
    }
  }

  /**
   * Lightweight session-log read: prefers `observeSession` with projectionMode
   * 'none' and disposes the lease immediately. `sessionQuery.readSession` runs
   * full log validation, message projections and deep-clones every event, which
   * takes seconds of CPU on multi-hundred-MB logs; observation returns the
   * cached immutable event array in a fraction of the time and supports real
   * AbortSignal cancellation on timeout. Falls back to `readSession` when the
   * host does not expose `observeSession`.
   * @param {any} service
   * @param {string} sessionId
   * @param {{ timeoutMs?: number }} [options]
   */
  const slowSessionSkip = new Map()
  const SLOW_SKIP_TTL_MS = 60_000

  async function readSessionSnapshotLite(service, sessionId, options = {}) {
    const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 15000
    const nowMs = Date.now()
    const skipUntil = slowSessionSkip.get(sessionId)
    if (skipUntil !== undefined && skipUntil > nowMs) {
      throw Object.assign(new Error(`session ${sessionId} recently timed out; skipped`), { code: 'timeout' })
    }
    const controller = new AbortController()
    let timer = null
    let timedOut = false
    try {
      // Timer stays ref'd for the duration of the race (cleared in finally):
      // an unref'd timer never fires when the underlying read promise hangs.
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          try { controller.abort() } catch { /* best-effort abort */ }
          reject(Object.assign(new Error(`session ${sessionId} read timed out after ${timeoutMs} ms`), { code: 'timeout' }))
        }, timeoutMs)
      })
      const readTask = typeof service?.observeSession === 'function'
        ? service.observeSession(sessionId, { projectionMode: 'none', signal: controller.signal }).then((obs) => {
            try {
              const events = Array.isArray(obs?.events) ? obs.events : []
              const inherited = Number.isInteger(obs?.inheritedEventCount) && obs.inheritedEventCount > 0 ? obs.inheritedEventCount : 0
              return { session: obs?.header ?? null, events, inheritedEventCount: inherited }
            } finally {
              try { if (typeof obs?.[Symbol.dispose] === 'function') obs[Symbol.dispose](); else obs?.dispose?.() } catch { /* lease disposal best-effort */ }
            }
          })
        : service.readSession(sessionId)
      return await Promise.race([readTask, timeoutPromise])
    } catch (error) {
      if (timedOut || error?.code === 'timeout') {
        slowSessionSkip.set(sessionId, Date.now() + SLOW_SKIP_TTL_MS)
        if (slowSessionSkip.size > 200) slowSessionSkip.delete(slowSessionSkip.keys().next().value)
      }
      throw error
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /** @returns {Promise<boolean>} */
  async function readEnabled() {
    const now = Date.now()
    if (enabledCache.loaded && now - enabledCache.at < ENABLED_TTL_MS) return enabledCache.value
    try {
      const state = await storage.readState()
      const settings = state !== null && typeof state.settings === 'object' && state.settings !== null ? state.settings : {}
      enabledCache = { value: settings.usageEnabled !== false, at: now, loaded: true }
    } catch (error) {
      log.warn(`读取统计开关失败，沿用当前值：${String(error?.message ?? error)}`)
      enabledCache = { value: enabledCache.value, at: now, loaded: true }
    }
    return enabledCache.value
  }

  /** @param {boolean} value @returns {Promise<boolean>} */
  async function writeEnabled(value) {
    await storage.updateState((state) => {
      const settings = state !== null && typeof state.settings === 'object' && state.settings !== null ? state.settings : {}
      return { ...state, settings: { ...settings, usageEnabled: value } }
    })
    enabledCache = { value, at: Date.now(), loaded: true }
    return value
  }

  /** @returns {Promise<{ doc: Record<string, any>, rejectedDayKeys: string[] }>} */
  async function readDoc() {
    const raw = await storage.readLedger()
    const now = new Date()
    const sanitized = sanitizeLedger(raw, { now })
    pruneDays(sanitized.doc, retentionDays(), now)
    return { doc: sanitized.doc, rejectedDayKeys: sanitized.rejectedDayKeys }
  }

  /**
   * Compact one session snapshot to the only records usage accounting needs:
   * route snapshots plus `assistant/message` usage envelopes. Fork-inherited
   * events are dropped here so a child never re-counts its parent's calls.
   * @param {readonly unknown[]} events
   * @param {number} fromIndex
   * @returns {Array<Record<string, unknown>>}
   */
  function compactFacts(events, fromIndex) {
    const facts = []
    // A forked session skips its inherited prefix, and that prefix is where the
    // route lives. Carry the last one forward as a synthetic route fact so the
    // child's own facts are attributed instead of landing in `unknown/unknown`.
    let prefixRoute = null
    for (let index = 0; index < fromIndex && index < events.length; index += 1) {
      const event = events[index]
      if (event === null || typeof event !== 'object') continue
      const route = routeFromEvent(event)
      if (route !== null) prefixRoute = route
    }
    if (prefixRoute !== null) {
      facts.push({ seq: -1, time: null, type: 'request/context', data: prefixRoute })
    }
    for (let index = 0; index < events.length; index += 1) {
      if (index < fromIndex) continue
      const event = events[index]
      if (event === null || typeof event !== 'object') continue
      const route = routeFromEvent(event)
      if (route !== null) {
        facts.push({ seq: event.seq, time: event.time, type: 'request/context', data: route })
        continue
      }
      if (event.type !== 'assistant/message') continue
      const usage = normalizeUsage(event.data?.usage)
      if (usage === null) continue
      facts.push({ seq: event.seq, time: event.time, type: 'assistant/message', data: { usage } })
    }
    return facts
  }

  /**
   * Fold pre-read event chunks into the ledger in one serialized
   * read-modify-write, so `days` and `cursor` always advance together.
   * @param {Array<{ sessionId: string, events: readonly unknown[], revision?: string | null }>} chunks
   */
  async function foldChunks(chunks) {
    if (chunks.length === 0) return { sessions: 0, counted: 0, skipped: 0 }
    const now = new Date()
    const retention = retentionDays()
    let counted = 0
    let skipped = 0
    await storage.updateLedger((ledger) => {
      const doc = sanitizeLedger(ledger, { now }).doc
      for (const chunk of chunks) {
        // The in-memory map is empty after a restart; the ledger's own record is
        // what keeps a turn that was already in flight attributable.
        const known = routes.get(chunk.sessionId) ?? doc.routes?.[chunk.sessionId] ?? null
        const result = foldSessionEvents(doc, {
          sessionId: chunk.sessionId,
          events: chunk.events,
          route: known,
          revision: chunk.revision ?? null,
          peakStateAt: peakStateAt(),
          now,
        })
        if (result.counted > 0) routes.set(chunk.sessionId, result.route)
        counted += result.counted
        skipped += result.skipped
      }
      pruneDays(doc, retention, now)
      return doc
    })
    return { sessions: chunks.length, counted, skipped }
  }

  /** Persist the replay outcome flags onto the ledger document. */
  async function updateMeta(patch) {
    const now = new Date()
    let changed = false
    const next = await storage.updateLedger((ledger) => {
      const doc = sanitizeLedger(ledger, { now }).doc
      const merged = { ...doc.meta, ...patch }
      changed = JSON.stringify(merged) !== JSON.stringify(doc.meta)
      if (!changed) return doc
      doc.meta = merged
      pruneDays(doc, retentionDays(), now)
      return doc
    })
    return { changed, doc: sanitizeLedger(next, { now }).doc }
  }

  /**
   * Record that history replay is impossible. The first time this happens
   * `since` becomes the statistics start; later calls keep the original instant
   * so restarts do not silently move the start of the record.
   * @param {string} reason
   */
  async function markReplayUnavailable(reason) {
    const { doc } = await readDoc()
    const meta = doc.meta ?? {}
    await updateMeta({
      historyReplay: meta.historyReplay === true,
      since: meta.historyReplay === true ? null : typeof meta.since === 'string' ? meta.since : moduleStartedAt.toISOString(),
      replayStatus: 'unavailable',
      sinceReason: reason,
    })
  }

  /**
   * Record a replay failure without moving the statistics start.
   * @param {string} reason
   */
  async function markReplayFailed(reason) {
    const { doc } = await readDoc()
    const meta = doc.meta ?? {}
    await updateMeta({
      historyReplay: meta.historyReplay === true,
      since: meta.historyReplay === true ? null : typeof meta.since === 'string' ? meta.since : moduleStartedAt.toISOString(),
      replayStatus: 'failed',
      sinceReason: reason,
      lastError: reason,
    })
  }

  /**
   * Read the sessions inside the replay window and fold them.
   * @param {'window' | 'full'} mode
   */
  async function runReplay(mode) {
    const started = Date.now()
    const capability = replayCapability()
    if (!capability.available) {
      await markReplayUnavailable(capability.reason)
      return { ok: false, code: 'unavailable', reason: capability.reason, sessions: 0, counted: 0 }
    }
    const now = new Date()
    const retention = retentionDays()
    const days = mode === 'full' ? retention : Math.min(replayDays(), retention)
    const windowStart = startOfLocalDay(util.daysAgo(days - 1)).getTime()
    const limit = replaySessionLimit()

    /** @type {{ doc: Record<string, any> }} */
    let cursors = { doc: {} }
    try {
      cursors = await readDoc()
    } catch (error) {
      log.warn(`读取用量台账失败：${String(error?.message ?? error)}`)
    }
    /** @param {string} sessionId */
    const cursorUpdatedAt = (sessionId) => {
      const entry = cursors.doc.cursor?.[sessionId]
      const at = entry !== undefined && typeof entry.updatedAt === 'string' ? Date.parse(entry.updatedAt) : Number.NaN
      return Number.isFinite(at) ? at : 0
    }

    let records
    try {
      records = await listSessionsBounded(capability.service, { timeoutMs: 15000, ttlMs: 15_000 })
    } catch (error) {
      const reason = `读取会话列表失败：${String(error?.message ?? error)}`
      await markReplayFailed(reason)
      return { ok: false, code: 'failed', reason, sessions: 0, counted: 0 }
    }

    const candidates = []
    for (const record of Array.isArray(records) ? records : []) {
      const header = record?.header
      const sessionId = typeof header?.id === 'string' ? header.id : null
      if (sessionId === null) continue
      const createdAt = typeof header?.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : 0
      const activity = Math.max(createdAt, cursorUpdatedAt(sessionId))
      if (mode !== 'full' && activity < windowStart && record?.live !== true) continue
      candidates.push({ sessionId, activity })
    }
    candidates.sort((left, right) => right.activity - left.activity)
    const snapshots = await sessionSnapshots()
    /** @type {Array<{ sessionId: string, activity: number, revision: string | null }>} */
    const readable = []
    const limitBytes = await maxLogBytes()
    let skippedLarge = 0
    let skippedLargeBytes = 0
    /** @type {string[]} */
    const skippedIds = []
    // A log whose revision matches the one recorded at its fold cannot have changed;
    // re-reading it would only re-derive the same cursor. This is what makes a
    // restart cheap: the first pass reads everything, later ones read only changes.
    const storedMeta = cursors.doc.meta
    const storedRevisions =
      storedMeta !== null && typeof storedMeta === 'object' && storedMeta.logRevisions !== null && typeof storedMeta.logRevisions === 'object'
        ? storedMeta.logRevisions
        : {}
    const storedRevision = (sessionId) => (typeof storedRevisions[sessionId] === 'string' ? storedRevisions[sessionId] : null)
    let skippedUnchanged = 0
    /** Candidates this pass could not read because the per-pass budget ran out. */
    let backlog = 0
    /** Revisions observed this pass; persisted so the next pass can skip them. */
    /** @type {Record<string, string>} */
    const seenRevisions = {}
    for (const candidate of candidates) {
      const snapshot = snapshots.get(candidate.sessionId)
      const size = snapshot === undefined ? null : snapshot.sizeBytes
      if (size !== null && size > limitBytes) {
        skippedLarge += 1
        skippedLargeBytes += size
        if (skippedIds.length < 20) skippedIds.push(candidate.sessionId)
        continue
      }
      const revision = snapshot === undefined ? null : snapshot.revision
      if (revision !== null && revision === storedRevision(candidate.sessionId)) {
        skippedUnchanged += 1
        seenRevisions[candidate.sessionId] = revision
        continue
      }
      if (readable.length < limit) {
        readable.push({ sessionId: candidate.sessionId, activity: candidate.activity, revision })
        if (revision !== null) seenRevisions[candidate.sessionId] = revision
      } else {
        backlog += 1
      }
    }
    const selected = readable
    replayProgress = { total: selected.length, scanned: 0, mode }

    let sessions = 0
    let counted = 0
    let skipped = 0
    let failed = 0
    let events = 0
    /** @type {Array<{ sessionId: string, events: readonly unknown[] }>} */
    let chunks = []
    const flush = async () => {
      if (chunks.length === 0) return
      try {
        const result = await foldChunks(chunks)
        counted += result.counted
        skipped += result.skipped
        sessions += result.sessions
      } catch (error) {
        log.warn(`回放写入用量台账失败：${String(error?.message ?? error)}`)
        failed += chunks.length
      }
      chunks = []
    }

    // Reads are dominated by the host's per-session log parse; a small pool keeps
    // the CPU busy without holding many large event arrays at once. Results are
    // still folded in list order so the ledger is deterministic.
    const readOne = async (candidate) => {
      try {
        return { candidate, snapshot: await readSessionSnapshotLite(capability.service, candidate.sessionId) }
      } catch (error) {
        return { candidate, error }
      }
    }
    /** @param {{ candidate: { sessionId: string }, snapshot?: any, error?: unknown }} result */
    const absorb = async (result) => {
      replayProgress.scanned += 1
      if (result.error !== undefined) {
        failed += 1
        log.warn(`回放会话 ${result.candidate.sessionId} 失败：${String(result.error?.message ?? result.error)}`)
        return
      }
      const snapshot = result.snapshot
      const rawEvents = Array.isArray(snapshot?.events) ? snapshot.events : []
      const inherited = Number.isInteger(snapshot?.inheritedEventCount) && snapshot.inheritedEventCount > 0 ? snapshot.inheritedEventCount : 0
      const facts = compactFacts(rawEvents, inherited)
      events += facts.length
      if (facts.length === 0) return
      chunks.push({ sessionId: result.candidate.sessionId, events: facts, revision: result.candidate.revision ?? null })
      if (chunks.length >= REPLAY_CHUNK_SESSIONS) await flush()
    }

    /** @type {Array<Promise<{ candidate: { sessionId: string }, snapshot?: any, error?: unknown }>>} */
    const readAhead = []
    try {
      for (const candidate of selected) {
        // A shutdown during a long replay must stop it, not keep writing into a
        // storage directory the host is about to remove.
        if (disposed) break
        readAhead.push(readOne(candidate))
        if (readAhead.length >= REPLAY_READ_CONCURRENCY) await absorb(await readAhead.shift())
      }
      while (readAhead.length > 0) await absorb(await readAhead.shift())
      await flush()
    } finally {
      replayProgress = null
    }

    lastReplayAtMs = Date.now()
    lastReplayResult = { backlog }
    const patch = {
      historyReplay: true,
      since: null,
      sinceReason: null,
      replayAt: new Date(lastReplayAtMs).toISOString(),
      replayStatus: failed > 0 && sessions === 0 ? 'failed' : 'ready',
      lastError: failed > 0 ? `${failed} 个会话回放失败（用量可能不完整）` : null,
      skippedLarge,
      skippedLargeBytes,
      skippedLargeIds: skippedIds,
      maxLogBytes: limitBytes,
      skippedUnchanged,
      backlog,
      logRevisions: seenRevisions,
    }
    await updateMeta(patch)
    return {
      ok: true,
      mode,
      at: patch.replayAt,
      sessions,
      candidates: selected.length,
      failed,
      events,
      counted,
      skipped,
      skippedLarge,
      skippedLargeBytes,
      skippedUnchanged,
      backlog,
      durationMs: Date.now() - started,
    }
  }

  /**
   * Wait at most `budgetMs` for the replay already in flight. A first pass over a
   * large corpus takes seconds; a page read must not block on it, so callers
   * answer with `pending` and let the client ask again.
   * @param {number} budgetMs
   * @param {Promise<unknown> | null} [started] the promise of a replay just kicked off
   * @returns {Promise<boolean>} whether the replay is no longer running
   */
  async function awaitReplayWithin(budgetMs, started = null) {
    // The caller often starts a replay and then waits on it: at that moment
    // `replayPromise` may still be unset because `ensureReplayReady` has not
    // finished reading its own prerequisites.
    const settledPromises = []
    if (replayPromise !== null) settledPromises.push(replayPromise.then(() => true, () => true))
    if (started !== null) settledPromises.push(started.then(() => true, () => true))
    if (settledPromises.length === 0) return true
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), budgetMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
    const result = await Promise.race([...settledPromises, timeout])
    clearTimeout(timer)
    return result === true
  }

  /** Replay state for pages that render progress while the first pass runs. */
  function replayState() {
    return {
      inFlight: replayPromise !== null,
      progress: replayProgress === null ? null : { total: replayProgress.total, scanned: replayProgress.scanned },
      lastAt: lastReplayAtMs > 0 ? new Date(lastReplayAtMs).toISOString() : null,
    }
  }

  /**
   * Replay at most once at a time, and only when the caller asks or when a
   * replay has never happened in this process.
   * @param {{ mode?: 'window' | 'full', force?: boolean }} [options]
   */
  async function ensureReplayReady(options = {}) {
    if (!(await readEnabled())) return { ok: false, code: 'disabled', reason: '统计已停用' }
    const mode = options.mode ?? 'window'
    if (replayPromise !== null) {
      try {
        return await replayPromise
      } catch (error) {
        return { ok: false, code: 'failed', reason: String(error?.message ?? error) }
      }
    }
    if (options.force !== true && lastReplayAtMs > 0) {
      return { ok: true, code: 'throttled', at: new Date(lastReplayAtMs).toISOString() }
    }
    const capability = replayCapability()
    if (!capability.available) {
      await markReplayUnavailable(capability.reason)
      return { ok: false, code: 'unavailable', reason: capability.reason }
    }
    replayPromise = runReplay(mode)
      .catch(async (error) => {
        const reason = String(error?.message ?? error)

        log.error(`用量回放失败：${reason}`)
        await markReplayFailed(reason).catch(() => {})
        return { ok: false, code: 'failed', reason }
      })
      .finally(() => {
        replayPromise = null
        const result = lastReplayResult
        if (!disposed && result !== null && result.backlog > 0 && backfillPasses < MAX_BACKFILL_PASSES) {
          backfillPasses += 1
          if (backfillTimer !== null) clearTimeout(backfillTimer)
          backfillTimer = setTimeout(() => {
            backfillTimer = null
            // `force` skips the throttle; folded logs are skipped by revision, so
            // this pass only reads the next batch of unfolded logs.
            void ensureReplayReady({ mode: 'window', force: true }).catch(() => {})
          }, BACKFILL_DELAY_MS)
          if (typeof backfillTimer.unref === 'function') backfillTimer.unref()
        }
      })
    return replayPromise
  }

  /**
   * Discard the ledger and rebuild it from a full/windowed replay while holding
   * the ledger lock, so live folds wait instead of racing the rebuild.
   * `storage.updateLedger()` cannot be used here: its mutator is synchronous and
   * cannot hold the lock across the replay reads.
   * @param {'window' | 'full'} mode
   */
  async function recomputeLedger(mode) {
    const capability = replayCapability()
    if (!capability.available) {
      return { ok: false, code: 'unavailable', reason: capability.reason }
    }
    const now = new Date()
    const retention = retentionDays()
    const days = mode === 'full' ? retention : Math.min(replayDays(), retention)
    const windowStart = startOfLocalDay(util.daysAgo(days - 1)).getTime()
    let records
    try {
      records = await listSessionsBounded(capability.service, { timeoutMs: 15000, ttlMs: 15_000 })
    } catch (error) {
      return { ok: false, code: 'failed', reason: `读取会话列表失败：${String(error?.message ?? error)}` }
    }
    const candidates = []
    for (const record of Array.isArray(records) ? records : []) {
      const header = record?.header
      const sessionId = typeof header?.id === 'string' ? header.id : null
      if (sessionId === null) continue
      const createdAt = typeof header?.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : 0
      if (mode !== 'full' && createdAt < windowStart && record?.live !== true) continue
      candidates.push({ sessionId, createdAt })
    }
    candidates.sort((left, right) => right.createdAt - left.createdAt)
    const selected = candidates.slice(0, replaySessionLimit())

    /** @type {Array<{ sessionId: string, events: readonly unknown[] }>} */
    const chunks = []
    let failed = 0
    let events = 0
    for (const candidate of selected) {
      try {
        const snapshot = await readSessionSnapshotLite(capability.service, candidate.sessionId)
        const rawEvents = Array.isArray(snapshot?.events) ? snapshot.events : []
        const inherited = Number.isInteger(snapshot?.inheritedEventCount) && snapshot.inheritedEventCount > 0 ? snapshot.inheritedEventCount : 0
        const facts = compactFacts(rawEvents, inherited)
        events += facts.length
        if (facts.length > 0) chunks.push({ sessionId: candidate.sessionId, events: facts })
      } catch (error) {
        failed += 1
        log.warn(`重算会话 ${candidate.sessionId} 失败：${String(error?.message ?? error)}`)
      }
    }

    const started = Date.now()
    // A capped rebuild only knows the sessions it read. Days older than the
    // oldest fact it actually saw are outside that knowledge, so they are carried
    // over instead of being silently deleted from the ledger.
    const capped = candidates.length > selected.length
    let earliestFactMs = null
    for (const chunk of chunks) {
      for (const fact of chunk.events) {
        const time = typeof fact.time === 'number' && Number.isFinite(fact.time) ? fact.time : null
        if (time === null) continue
        if (earliestFactMs === null || time < earliestFactMs) earliestFactMs = time
      }
    }
    /** @type {{ counted: number, sessions: number }} */
    let folded = { counted: 0, sessions: 0 }
    /** Days kept because a capped rebuild had no session covering them. */
    let carriedDays = 0
    await storage.withLock('ledger', async () => {
      const rebuilt = emptyLedgerDoc(now)
      // Rebuild under the lock; a live fold that arrives meanwhile queues behind
      // this transaction and then sees the rebuilt cursor.
      routes.clear()
      for (const chunk of chunks) {
        const result = foldSessionEvents(rebuilt, { sessionId: chunk.sessionId, events: chunk.events, peakStateAt: peakStateAt(), now })
        folded.counted += result.counted
        if (result.counted > 0) routes.set(chunk.sessionId, result.route)
      }
      folded.sessions = chunks.length
      if (capped && earliestFactMs !== null) {
        const coveredFrom = util.localDayKey(new Date(earliestFactMs))
        const previous = await readDoc()
        for (const [day, buckets] of Object.entries(previous.doc.days ?? {})) {
          if (day >= coveredFrom || rebuilt.days[day] !== undefined) continue
          rebuilt.days[day] = buckets
          carriedDays += 1
        }
      }
      rebuilt.meta = {
        historyReplay: true,
        since: null,
        sinceReason: null,
        replayAt: now.toISOString(),
        replayStatus: 'ready',
        lastError: failed > 0 ? `${failed} 个会话重算失败（用量可能不完整）` : null,
        recomputedAt: now.toISOString(),
        recomputeMode: mode,
        carriedDays,
      }
      pruneDays(rebuilt, retention, now)
      await writeJsonAtomic(storage.paths.ledger, rebuilt)
    })
    lastReplayAtMs = Date.now()
    const { doc } = await readDoc()
    const stats = ledgerStats(doc)
    return {
      ok: true,
      mode,
      at: now.toISOString(),
      sessions: folded.sessions,
      candidates: selected.length,
      failed,
      events,
      counted: folded.counted,
      carriedDays,
      durationMs: Date.now() - started,
      days: stats.dayCount,
      calls: stats.calls,
      totalTokens: stats.totalTokens,
      updatedAt: doc.updatedAt ?? null,
    }
  }

  /** Serialize recompute so two browser tabs cannot rebuild at the same time. */
  function serializedRecompute(mode) {
    const next = recomputeChain.then(
      () => recomputeLedger(mode),
      () => recomputeLedger(mode),
    )
    recomputeChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /* ------------------------------------------------------------------------ */
  /* Live capture                                                             */
  /* ------------------------------------------------------------------------ */

  /** @param {unknown} session @param {unknown} event */
  function onLiveEvent(session, event) {
    if (disposed || !enabledCache.value) return
    if (event === null || typeof event !== 'object' || session === null || typeof session !== 'object') return
    const sessionId = typeof session.id === 'string' ? session.id : typeof session.header?.id === 'string' ? session.header.id : null
    if (sessionId === null) return
    const route = routeFromEvent(event)
    if (route !== null) {
      routes.set(sessionId, route)
      return
    }
    if (event.type !== 'assistant/message') return
    if (normalizeUsage(event.data?.usage) === null) return
    const list = pending.get(sessionId) ?? []
    if (list.length >= MAX_PENDING_EVENTS) {
      log.warn(`会话 ${sessionId} 的待写入用量事件超过上限，已丢弃最旧的事件（下次回放补回）`)
      list.shift()
    }
    list.push(event)
    pending.set(sessionId, list)
    scheduleFlush()
  }

  function scheduleFlush() {
    if (flushTimer !== null) return
    flushTimer = setTimeout(() => {
      flushTimer = null
      flushChain = flushChain.then(
        () => flushPending(),
        () => flushPending(),
      )
    }, FLUSH_DEBOUNCE_MS)
    if (typeof flushTimer.unref === 'function') flushTimer.unref()
  }

  async function flushPending() {
    if (pending.size === 0) return { counted: 0, sessions: 0 }
    const batch = pending
    pending = new Map()
    const chunks = []
    for (const [sessionId, events] of batch) chunks.push({ sessionId, events })
    try {
      return await foldChunks(chunks)
    } catch (error) {
      log.warn(`写入增量用量失败：${String(error?.message ?? error)}`)
      // Re-queue for the next flush; a later replay also recovers them because
      // the cursor did not advance.
      for (const [sessionId, events] of batch) {
        const list = pending.get(sessionId) ?? []
        pending.set(sessionId, [...events, ...list].slice(-MAX_PENDING_EVENTS))
      }
      scheduleFlush()
      return { counted: 0, sessions: 0 }
    }
  }

  async function flushNow() {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    // Chain onto flushChain instead of calling flushPending() directly: if a
    // debounce-triggered flush is already in flight on flushChain, a direct call
    // sees `pending.size === 0` and resolves before the in-flight write lands,
    // causing readers (overview / tests) to read stale ledger bytes.
    flushChain = flushChain.then(
      () => flushPending(),
      () => flushPending(),
    )
    await flushChain
  }

  function subscribeLive() {
    const ctx = core.ctx
    if (typeof ctx?.on !== 'function') return false
    try {
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => {
          const off = ctx.on('session/event', onLiveEvent)
          return () => {
            disposed = true
            if (backfillTimer !== null) {
              clearTimeout(backfillTimer)
              backfillTimer = null
            }
            try {
              if (typeof off === 'function') off()
            } catch {
              // A failing disposer must not break shutdown.
            }
          }
        }, 'acc: usage capture')
      } else {
        ctx.on('session/event', onLiveEvent)
      }
      return true
    } catch (error) {
      log.warn(`订阅 session/event 失败，仅使用回放：${String(error?.message ?? error)}`)
      return false
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Response shaping                                                         */
  /* ------------------------------------------------------------------------ */

  /**
   * Statistics start: with full history replay the retention window is the
   * start; without it the ledger can only vouch for facts recorded after the
   * plugin was enabled, and that instant must be shown instead of a zero.
   * @param {Record<string, any>} doc
   */
  function sourceState(doc) {
    const meta = doc.meta ?? {}
    const capacity = replayCapability()
    const historyReplay = meta.historyReplay === true
    const rawSince = typeof meta.since === 'string' ? meta.since : moduleStartedAt.toISOString()
    return {
      historyReplay,
      capable: capacity.available,
      since: historyReplay ? null : rawSince,
      sinceDay: historyReplay ? null : util.localDayKey(new Date(rawSince)),
      sinceReason:
        historyReplay
          ? null
          : typeof meta.sinceReason === 'string' && meta.sinceReason.length > 0
            ? meta.sinceReason
            : '宿主不支持历史会话用量回放，只能从插件启用时刻开始累积',
      status: typeof meta.replayStatus === 'string' ? meta.replayStatus : 'never',
      at: typeof meta.replayAt === 'string' ? meta.replayAt : null,
      lastError: typeof meta.lastError === 'string' ? meta.lastError : null,
      skippedLarge: clampInt(meta.skippedLarge, 0, 100000, 0),
      skippedLargeBytes: clampInt(meta.skippedLargeBytes, 0, Number.MAX_SAFE_INTEGER, 0),
      skippedLargeIds: Array.isArray(meta.skippedLargeIds) ? meta.skippedLargeIds.filter((id) => typeof id === 'string').slice(0, 20) : [],
      maxLogBytes: clampInt(meta.maxLogBytes, 1, Number.MAX_SAFE_INTEGER, DEFAULT_MAX_LOG_BYTES),
      skippedUnchanged: clampInt(meta.skippedUnchanged, 0, 100000, 0),
      backlog: clampInt(meta.backlog, 0, 100000, 0),
      retentionDays: retentionDays(),
      liveCapture: liveAvailable,
    }
  }

  /**
   * Whether the totals are incomplete because a log was too large to fold.
   * @param {Record<string, any>} source
   * @returns {{ available: boolean, skippedLarge: number, skippedBytes: number, maxBytes: number, reason: string | null }}
   */
  function replayPartial(source) {
    const skippedLarge = clampInt(source?.skippedLarge, 0, 100000, 0)
    const skippedBytes = clampInt(source?.skippedLargeBytes, 0, Number.MAX_SAFE_INTEGER, 0)
    const maxBytes = clampInt(source?.maxLogBytes, 1, Number.MAX_SAFE_INTEGER, DEFAULT_MAX_LOG_BYTES)
    return {
      available: skippedLarge > 0,
      skippedLarge,
      skippedBytes,
      maxBytes,
      // The page names these so the warning points at something the user can open.
      ids: Array.isArray(source?.skippedLargeIds) ? source.skippedLargeIds.filter((id) => typeof id === 'string').slice(0, 20) : [],
      reason:
        skippedLarge > 0
          ? `${skippedLarge} 个会话日志超过 ${Math.round(maxBytes / (1024 * 1024))} MiB，未参与统计（合计 ${util.formatBytes(skippedBytes)}）`
          : null,
    }
  }

  /** Machine-readable accounting definition the page localizes and renders. */
  function caliberOf(source) {
    let timezone = 'local'
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'local'
    } catch {
      timezone = 'local'
    }
    return {
      totalTokens: 'uncachedInputTokens+cacheReadTokens+cacheWriteTokens+outputTokens',
      billedInputTokens: 'uncachedInputTokens+cacheReadTokens+cacheWriteTokens',
      uncachedInput: 'dsh-llm TokenUsage.inputTokens',
      calls: 'assistant/message-with-usage',
      dayBasis: 'local',
      timezone,
      unknownBucket: 'unknown',
      reasoningTokens: 'subset-of-output',
      includesDeletedSessions: true,
      cost: 'estimated',
      source: 'session/event + sessionQuery.readSession',
      historyReplay: source.historyReplay,
      since: source.since,
      sinceDay: source.sinceDay,
      retentionDays: source.retentionDays,
    }
  }

  /**
   * Cost figures for one day view. `usage.today` and the selected day of
   * `usage.overview` share this so the headline spend cannot drift between the
   * sidebar chip and the page.
   * @param {any} view dayView result
   * @param {ReturnType<typeof resolvePrices>} priceSet resolved price set
   */
  function dayCostSummary(view, priceSet) {
    const costs = costRows(
      view.providers,
      priceSet.prices,
      Number(core.config?.usageOffPeakRatio ?? 0.5),
      pricingFallback(priceSet.prices),
    )
    const splitModels = costs.providers.flatMap((row) => row.models).filter((row) => row.costMethod === 'split' || row.costMethod === 'partial')
    const offTokens = splitModels.reduce((sum, row) => sum + Number(row.totals.split?.offPeak?.totalTokens ?? 0), 0)
    const classifiedTokens = splitModels.reduce(
      (sum, row) => sum + Number(row.totals.split?.peak?.totalTokens ?? 0) + Number(row.totals.split?.offPeak?.totalTokens ?? 0),
      0,
    )
    const costMethod = costs.providers.some((row) => row.models.some((model) => model.costMethod === 'split' || model.costMethod === 'partial'))
      ? costs.providers.every((row) => row.models.every((model) => model.costMethod === 'split' || model.costMethod === 'flat'))
        ? 'split'
        : 'partial'
      : 'flat'
    return {
      cost: costs.cost,
      currencies: costs.currencies,
      costByCurrency: costs.costByCurrency ?? {},
      currency: costs.currencies.length === 1 ? costs.currencies[0] : null,
      breakdown: costs.breakdown,
      priced: priceSet.prices.length > 0,
      unpricedCount: costs.unpriced.length,
      costMethod,
      offPeakShare: view.totals.totalTokens > 0 ? offTokens / view.totals.totalTokens : null,
      classifiedShare: view.totals.totalTokens > 0 ? Math.min(1, classifiedTokens / view.totals.totalTokens) : null,
    }
  }

  /** @param {Record<string, any>} doc @param {string} date @param {Record<string, any>} source @param {ReturnType<typeof resolvePrices>} priceSet */
  function dayBlock(doc, date, source, priceSet) {
    const view = dayView(doc, date)
    const chart = chartRows(view.providers)
    const beforeStatsStart = source.historyReplay !== true && source.sinceDay !== null && date < source.sinceDay
    const costSummary = dayCostSummary(view, priceSet)
    return {
      date,
      totals: view.totals,
      // The headline hit rate covers routes that report cache activity; the day
      // totals still sum everything, so both numbers are honest about their scope.
      cache: cacheEfficiency(view.providers),
      providers: chart.rows,
      truncated: chart.truncated,
      hasData: view.hasData,
      beforeStatsStart,
      cost: costSummary.cost,
      currency: costSummary.currency,
      currencies: costSummary.currencies,
      priced: costSummary.priced,
      unpricedCount: costSummary.unpricedCount,
    }
  }

  /**
   * Resolve the requested trend window against retention and (when history
   * cannot be replayed) against the statistics start day.
   * @param {Record<string, unknown>} params
   * @param {{ today: string, sinceDay: string | null }} limits
   */
  function resolveWindow(params, limits) {
    const retention = retentionDays()
    const retentionStart = util.localDayKey(util.daysAgo(retention - 1))
    const hasFrom = params.from !== undefined && params.from !== null
    const hasTo = params.to !== undefined && params.to !== null
    let from
    let to
    if (hasFrom || hasTo) {
      if (!hasFrom || !hasTo) throw core.errors.badRequest('自定义时间范围必须同时提供 from 与 to', { hint: '格式 YYYY-MM-DD（本地日）' })
      from = util.strParam(params, 'from', { max: 10 })
      to = util.strParam(params, 'to', { max: 10 })
      if (!util.isLocalDayKey(from)) throw core.errors.badRequest(`非法日期：${from}`, { hint: '必须存在且格式为 YYYY-MM-DD（本地日）' })
      if (!util.isLocalDayKey(to)) throw core.errors.badRequest(`非法日期：${to}`, { hint: '必须存在且格式为 YYYY-MM-DD（本地日）' })
      if (from > to) throw core.errors.badRequest('时间范围起止颠倒（from 晚于 to）')
      const span = Math.round((Date.parse(`${to}T00:00:00`) - Date.parse(`${from}T00:00:00`)) / 86_400_000) + 1
      if (!Number.isFinite(span) || span > retention) {
        throw core.errors.badRequest(`时间范围超过保留期（${retention} 天）`, { hint: `请缩短范围，或调大 config.usageRetentionDays` })
      }
      if (to > limits.today) throw core.errors.badRequest(`时间范围不能晚于今天（${limits.today}）`)
    } else {
      const requested = clampInt(params.days, 1, retention, 30)
      const window = dayWindow(limits.today, requested)
      from = window.from
      to = window.to
    }
    if (from < retentionStart) from = retentionStart
    if (limits.sinceDay !== null && from < limits.sinceDay) from = limits.sinceDay
    if (from > to) from = to
    return { from, to, retentionDays: retention, retentionStart }
  }

  /* ------------------------------------------------------------------------ */
  /* Module                                                                   */
  /* ------------------------------------------------------------------------ */

  /**
   * Percent change between two numbers. A zero or missing baseline has no
   * meaningful percentage, so the caller renders "no previous data" instead of
   * an infinite growth figure.
   * @param {number} current
   * @param {number} previous
   * @returns {number | null}
   */
  function deltaPct(current, previous) {
    if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return null
    return Math.round(((current - previous) / previous) * 1000) / 10
  }

  /** @param {Array<number>} values @returns {number | null} */
  function medianOf(values) {
    const list = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b)
    if (list.length === 0) return null
    const middle = Math.floor(list.length / 2)
    return list.length % 2 === 1 ? list[middle] : (list[middle - 1] + list[middle]) / 2
  }

  /**
   * Resolve the price list from the three sources. Configuration wins, then an
   * operator-supplied LiteLLM table, then the dated DeepSeek rates.
   * @returns {Promise<ReturnType<typeof resolvePrices>>}
   */
  /** Strict read of plugin price overrides; throws when stored overrides fail validation. */
  async function readPriceOverridesStrict() {
    const state = await core.storage.readState()
    return normalizePriceOverrides(state?.pricing?.overrides)
  }

  /** @returns {Promise<{ list: Array<Record<string, any>>, error: string | null }>} */
  async function priceOverridesStatus() {
    try {
      return { list: await readPriceOverridesStrict(), error: null }
    } catch (error) {
      // Price estimation still runs with config/table/builtin, but the UI is told
      // overrides are broken and writes are refused rather than wiping them.
      const message = String(error?.message ?? error)
      log.warn('价格覆盖配置无效，本次计价暂不应用覆盖：' + message)
      return { list: [], error: message }
    }
  }

  async function resolvePriceSet() {
    const configured = Array.isArray(core.config?.usagePrices) ? core.config.usagePrices : []
    const { list: overrides } = await priceOverridesStatus()
    const table = await loadPriceTable(core.config?.usagePriceTablePath ?? '')
    return resolvePrices({ configured, overrides, table, builtin: core.config?.usageBuiltinPrices !== false })
  }

  /**
   * Classifier for one event timestamp: 'peak' or 'offPeak'. Every folded fact
   * keeps its window in a sub-bucket, which is what makes an exact per-day cost
   * possible even when the day spans both windows.
   * @returns {(time: unknown) => 'peak' | 'offPeak' | null}
   */
  function peakStateAt() {
    const windows = Array.isArray(core.config?.usagePeakWindows) && core.config.usagePeakWindows.length > 0
      ? core.config.usagePeakWindows
      : DEFAULT_PEAK_WINDOWS
    const holidays = Array.isArray(core.config?.usagePeakHolidays) ? core.config.usagePeakHolidays : []
    const ratio = Number(core.config?.usageOffPeakRatio ?? 0.5)
    return (time) => {
      const ms = typeof time === 'number' && Number.isFinite(time) && time > 0 ? time : null
      if (ms === null) return null
      return peakState(ms, { windows, holidays, offPeakRatio: ratio }).state === 'peak' ? 'peak' : 'offPeak'
    }
  }

  /**
   * Family fallback for the built-in list: the published pricing page bills a
   * whole Flash or Pro family rather than one exact model id, so
   * `deepseek-v4.1-flash` and relay spellings resolve to the same rate.
   * Disabled when the operator turned the built-in list off.
   * @returns {((provider: string, model: string) => object | null) | null}
   */
  function familyFallback() {
    if (core.config?.usageBuiltinPrices === false) return null
    // Matching is by model family, not by route: `deepseek-v4.1-flash`, a relay's
    // `deepseek/deepseek-v4.1-flash-1017`, an `-eco` alias and a `~deepseek/…`
    // prefix are the same published model and bill at the same rate. A route with
    // its own price or a real zero cost is expressed through `usagePrices`, which
    // always wins over this fallback.
    return (provider, model) => {
      const priced = builtinPriceFor(model)
      return priced === null ? null : { ...priced, provider, familyMatch: true }
    }
  }

  /**
   * Fallback used after exact provider/model matching (config > overrides >
   * table > built-in) misses: first plugin overrides matched by normalized model
   * id (strip vendor prefix + lowercase), then the built-in DeepSeek family rate
   * with off-peak disabled for a user override so family defaults never override
   * an explicit override.
   * @param {ReadonlyArray<object>} [allPrices] resolved price set (entries carry origin)
   * @returns {(provider: string, model: string) => object | null}
   */
  function pricingFallback(allPrices = []) {
    const overrides = (Array.isArray(allPrices) ? allPrices : []).filter((entry) => entry !== null && typeof entry === 'object' && entry.origin === 'overrides')
    const scoped = new Map()
    const unscoped = new Map()
    for (const entry of overrides) {
      const normModel = normalizeModelId(entry.model)
      if (entry.provider !== undefined && entry.provider !== null) scoped.set(`${entry.provider}|${normModel}`, entry)
      else if (!unscoped.has(normModel)) unscoped.set(normModel, entry)
    }
    const builtin = familyFallback()
    return (provider, model) => {
      const normModel = normalizeModelId(model)
      const match = scoped.get(`${provider}|${normModel}`) ?? unscoped.get(normModel)
      if (match !== undefined) return { ...match, offPeak: match.offPeak === true, offPeakRatio: match.offPeakRatio, familyMatch: true }
      if (builtin !== null) return builtin(provider, model)
      return null
    }
  }

  /**
   * Current peak/off-peak state from configuration, defaulting to the published
   * DeepSeek windows when the operator configured none.
   * @param {Date} at
   * @returns {ReturnType<typeof peakState>}
   */
  function peakInfo(at) {
    const windows = Array.isArray(core.config?.usagePeakWindows) && core.config.usagePeakWindows.length > 0
      ? core.config.usagePeakWindows
      : DEFAULT_PEAK_WINDOWS
    const holidays = Array.isArray(core.config?.usagePeakHolidays) ? core.config.usagePeakHolidays : []
    return {
      ...peakState(at.getTime(), {
        windows,
        holidays,
        offPeakRatio: TypeofNumber(core.config?.usageOffPeakRatio, 0.5),
      }),
      // The published rule excludes Chinese public holidays, but the calendar is
      // not derivable here: the panel must say whether it was configured rather
      // than silently billing a weekday holiday at peak.
      holidaysConfigured: holidays.length > 0,
    }
  }

  /**
   * Resolve a configured number with a fallback, keeping the call sites short.
   * @param {unknown} value
   * @param {number} fallback
   * @returns {number}
   */
  function TypeofNumber(value, fallback) {
    const number = Number(value)
    return Number.isFinite(number) ? number : fallback
  }

  /**
   * $/M tokens for a row. Null when the row is unpriced or empty, so the outlier
   * pass never flags a row it cannot compare.
   * @param {number | null} cost
   * @param {{ totalTokens?: number }} totals
   * @returns {number | null}
   */
  function perMillionOf(cost, totals) {
    const tokens = Number(totals?.totalTokens ?? 0)
    if (typeof cost !== 'number' || !Number.isFinite(cost) || tokens <= 0) return null
    return (cost / tokens) * 1_000_000
  }

  /**
   * Attach window-over-window deltas to a provider/model row. Only the three
   * comparable quantities are projected: tokens, calls, and cost.
   * @param {any} row
   * @param {any} previousRow
   * @returns {any}
   */
  function withDelta(row, previousRow) {
    const current = row.totals ?? {}
    const previous = previousRow?.totals ?? null
    return {
      ...row,
      delta: {
        totalTokens: previous === null ? null : deltaPct(Number(current.totalTokens ?? 0), Number(previous.totalTokens ?? 0)),
        calls: previous === null ? null : deltaPct(Number(current.calls ?? 0), Number(previous.calls ?? 0)),
        cost: previousRow === undefined || previousRow === null || previousRow.cost === null || row.cost === null
          ? null
          : deltaPct(Number(row.cost), Number(previousRow.cost)),
      },
    }
  }

  /**
   * Provider- and model-level usage over one window, with optional cost. Both
   * panels share this projection so their numbers cannot diverge from the daily
   * table: the same ledger reducers, grouped the other way.
   * @param {{ days?: number, refresh?: boolean }} input
   * @returns {Promise<Record<string, unknown>>}
   */
  async function windowUsage(input) {
    const days = Math.max(1, Math.min(370, Math.trunc(Number(input.days) || 30)))
    if (input.refresh === true) await ensureReplayReady({ mode: 'window', force: true })
    await flushNow()
    const { doc, rejectedDayKeys } = await readDoc()
    const now = new Date()
    const today = util.localDayKey(now)
    const window = dayWindow(today, days)
    const trend = rangeView(doc, window.from, window.to)
    const priceSet = await resolvePriceSet()
    const prices = priceSet.prices
    const offPeakRatio = Number(core.config?.usageOffPeakRatio ?? 0.5)
    const fallback = pricingFallback(priceSet.prices)
    const resolve = priceResolver(prices, fallback)
    const providerCosts = costRows(trend.providers, prices, offPeakRatio, fallback)
    const models = modelSummaries(trend.providers)
    // Cost per model: sum its provider rows under the same price list.
    const modelCosts = models.map((row) => {
      // One model can run on several providers at different prices and, in
      // principle, different currencies. Amounts are only addable inside one
      // currency, so a mixed row reports the sources and no total.
      const amountsByCurrency = new Map()
      let pricedProviders = 0
      for (const entry of row.providers) {
        const price = resolve(entry.provider, row.model)
        const ratio = offPeakEligible(price) ? offPeakRatioFor(price, offPeakRatio) : 1
        const amount = costOfSplit(entry.totals, price, ratio).amount
        if (amount === null) continue
        pricedProviders += 1
        amountsByCurrency.set(price.currency, (amountsByCurrency.get(price.currency) ?? 0) + amount)
      }
      const currencies = [...amountsByCurrency.keys()]
      const single = currencies.length === 1
      const unpricedProviders = []
      for (const entry of row.providers) {
        const price = resolve(entry.provider, row.model)
        if (costOfSplit(entry.totals, price, offPeakEligible(price) ? offPeakRatioFor(price, offPeakRatio) : 1).amount === null) unpricedProviders.push(entry.provider)
      }
      const costByCurrency = {}
      for (const [cur, val] of amountsByCurrency.entries()) costByCurrency[cur] = Math.round(Number(val) * 1e6) / 1e6
      return {
        ...row,
        cost: single ? costByCurrency[currencies[0]] : null,
        currency: single ? currencies[0] : null,
        currencies,
        costByCurrency,
        pricedProviders,
        totalProviders: row.providers.length,
        unpricedProviders,
        pricingState: unpricedProviders.length === 0 ? 'priced' : pricedProviders === 0 ? 'unpriced' : 'partial',
      }
    })
    // Previous window: the same length, ending the day before this window starts.
    const previousWindow = dayWindow(shiftDay(window.from, -1), days)
    const previousTrend = rangeView(doc, previousWindow.from, previousWindow.to)
    const previousCosts = costRows(previousTrend.providers, prices, offPeakRatio, fallback)
    const retentionStart = util.localDayKey(util.daysAgo(retentionDays() - 1))
    const previousAvailable = previousTrend.daysWithData > 0 && previousWindow.from >= retentionStart
    const previousProviderRows = new Map(previousCosts.providers.map((row) => [row.provider, row]))
    // Per-model previous totals: merge all providers that ran the same model.
    const previousModels = modelSummaries(previousTrend.providers)
    const previousModelCosts = new Map()
    for (const row of previousModels) {
      let cost = null
      let currency = null
      for (const entry of row.providers) {
        const price = resolve(entry.provider, row.model)
        const amount = costOfSplit(entry.totals, price, offPeakRatio).amount
        if (amount === null) continue
        currency = currency ?? price.currency
        cost = (cost ?? 0) + amount
      }
      previousModelCosts.set(row.model, { ...row, cost: cost === null ? null : Math.round(Number(cost) * 1e6) / 1e6, currency })
    }
    const factor = Number(core.config?.usageOutlierFactor ?? 3)
    const pricedModelRows = modelCosts.filter((row) => row.cost !== null)
    const medianPerMillion = medianOf(pricedModelRows.map((row) => perMillionOf(row.cost, row.totals)))
    const enrichedModels = modelCosts.map((row) => {
      const previousRow = previousModelCosts.get(row.model) ?? null
      const perMillion = perMillionOf(row.cost, row.totals)
      const multiple = perMillion !== null && medianPerMillion !== null && medianPerMillion > 0 ? perMillion / medianPerMillion : null
      return {
        ...withDelta({ ...row, perMillion }, previousRow ?? undefined),
        outlier: multiple !== null && multiple >= factor,
        multiple,
      }
    })
    const enrichedProviders = providerCosts.providers.map((row) => {
      const previousRow = previousProviderRows.get(row.provider) ?? null
      const splitRows = row.models.filter((entry) => entry.costMethod === 'split' || entry.costMethod === 'partial')
      const totalTokens = Number(row.totals.totalTokens ?? 0)
      const offTokens = splitRows.reduce((sum, entry) => sum + Number(entry.totals.split?.offPeak?.totalTokens ?? 0), 0)
      const classified = splitRows.reduce(
        (sum, entry) => sum + Number(entry.totals.split?.peak?.totalTokens ?? 0) + Number(entry.totals.split?.offPeak?.totalTokens ?? 0),
        0,
      )
      return {
        ...withDelta(
          {
            ...row,
            perMillion: perMillionOf(row.cost, row.totals),
            costMethod: splitRows.length === 0
              ? 'flat'
              : splitRows.every((entry) => entry.costMethod === 'split')
                ? 'split'
                : 'partial',
            offPeakShare: totalTokens > 0 ? offTokens / totalTokens : null,
            classifiedShare: totalTokens > 0 ? classified / totalTokens : null,
          },
          previousRow ?? undefined,
        ),
      }
    })
    const totalsDelta = {
      totalTokens: previousAvailable ? deltaPct(trend.totals.totalTokens, previousTrend.totals.totalTokens) : null,
      calls: previousAvailable ? deltaPct(trend.totals.calls, previousTrend.totals.calls) : null,
      cost: previousAvailable ? deltaPct(providerCosts.cost ?? 0, previousCosts.cost ?? 0) : null,
    }
    return {
      available: true,
      generatedAt: now.toISOString(),
      window: { days, from: window.from, to: window.to },
      totals: trend.totals,
      totalsDelta,
      previous: {
        available: previousAvailable,
        window: { days, from: previousWindow.from, to: previousWindow.to },
        totals: previousTrend.totals,
        cost: previousCosts.cost,
        daysWithData: previousTrend.daysWithData,
      },
      providers: enrichedProviders,
      models: enrichedModels,
      unpriced: providerCosts.unpriced,
      cost: providerCosts.cost,
      currencies: providerCosts.currencies,
      breakdown: providerCosts.breakdown,
      // Entries the operator supplied (config or local table); the built-in list
      // is reported through `prices.source` so "0 configured" still reads honestly.
      pricesConfigured: priceSet.counts.configured + priceSet.counts.table,
      prices: priceSet,
      peak: peakInfo(now),
      rejectedDayKeys: rejectedDayKeys.slice(0, 50),
      daysWithData: trend.daysWithData,
      series: trend.days,
    }
  }

  async function usageRecordsImpl(days, limit, sessionCap) {
          const service = replayCapability()
          if (service.available !== true) {
            return { available: false, reason: service.reason, records: [], calls: 0 }
          }
          const windowStart = startOfLocalDay(util.daysAgo(days - 1)).getTime()
          let doc = { cursor: {}, routes: {} }
          try {
            doc = await readDoc()
          } catch {
            // A ledger read failure only costs the ranking; the logs are the source.
          }
          const cursorAt = (sessionId) => {
            const entry = doc.cursor?.[sessionId]
            const at = entry !== undefined && typeof entry.updatedAt === 'string' ? Date.parse(entry.updatedAt) : Number.NaN
            return Number.isFinite(at) ? at : 0
          }
          let listed
          try {
            listed = await listSessionsBounded(service.service, { timeoutMs: 6000, ttlMs: 15_000 })
          } catch (error) {
            return { available: false, reason: `读取会话列表失败：${String(error?.message ?? error)}`, records: [], calls: 0 }
          }
          const sessions = []
          for (const record of Array.isArray(listed) ? listed : []) {
            const header = record?.header
            const sessionId = typeof header?.id === 'string' ? header.id : null
            if (sessionId === null) continue
            // Subagent sessions carry their own logs; their calls already appear in
            // the parent's accounting, so counting them twice would inflate records.
            if (typeof header?.parentSession === 'string' && header.parentSession.length > 0) continue
            const createdAt = typeof header?.createdAt === 'number' && Number.isFinite(header.createdAt) ? header.createdAt : 0
            sessions.push({ sessionId, title: typeof header?.title === 'string' ? header.title : null, activity: Math.max(createdAt, cursorAt(sessionId)) })
          }
          sessions.sort((left, right) => right.activity - left.activity)
                      const scanned = sessions.slice(0, sessionCap)

          const prices = await resolvePriceSet()
          const fallback = pricingFallback(prices.prices)
          const resolve = priceResolver(prices.prices, fallback)
          const ratio = Number(core.config?.usageOffPeakRatio ?? 0.5)
          const records = []
          let scannedSessions = 0
          // Reading a huge session log can take a very long time; keep the records
          // view responsive with a per-log and whole-scan budget and report the
          // skipped logs honestly instead of hanging forever.
          const SESSION_READ_TIMEOUT_MS = 2000
          const SCAN_BUDGET_MS = 3000
          const scanStartedAt = Date.now()
          let sessionsSkippedSlow = 0
          let scanTimedOut = false
          const readWithTimeout = (sessionId, remainingMs) => {
            const limit = Math.max(250, Math.min(SESSION_READ_TIMEOUT_MS, remainingMs))
            return readSessionSnapshotLite(service.service, sessionId, { timeoutMs: limit })
          }
          // Hoist the peak classifier once per scan (rebuilding it per event re-parses
          // holiday/window config thousands of times).
          const classifier = peakStateAt()
          let budgetExhausted = false
          for (const candidate of scanned) {
            if (budgetExhausted) break
            const elapsed = Date.now() - scanStartedAt
            if (elapsed >= SCAN_BUDGET_MS) {
              scanTimedOut = true
              break
            }
            let snapshot
            try {
              snapshot = await readWithTimeout(candidate.sessionId, SCAN_BUDGET_MS - elapsed)
            } catch (error) {
              if (error && error.code === 'timeout') sessionsSkippedSlow += 1
              continue
            }
            scannedSessions += 1
            const events = Array.isArray(snapshot?.events) ? snapshot.events : []
            let route = { provider: 'unknown', model: 'unknown' }
            for (let ei = 0; ei < events.length; ei += 1) {
              // Yield periodically so the main event loop never stalls for seconds
              // behind one giant session log.
              if (ei > 0 && ei % 2000 === 0) {
                await new Promise((resolve) => setImmediate(resolve))
                if (Date.now() - scanStartedAt >= SCAN_BUDGET_MS + SESSION_READ_TIMEOUT_MS) {
                  scanTimedOut = true
                  budgetExhausted = true
                  break
                }
              }
              const event = events[ei]
              if (event === null || typeof event !== 'object') continue
              const next = routeFromEvent(event)
              if (next !== null) {
                route = next
                continue
              }
              if (event.type !== 'assistant/message') continue
              const usage = normalizeUsage(event.data?.usage)
              if (usage === null) continue
              const at = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : 0
              if (at < windowStart) continue
              const totals = { uncachedInputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens, reasoningTokens: usage.reasoningTokens, calls: usage.calls }
              const price = resolve(route.provider, route.model)
              const windowState = classifier === null ? null : classifier(at)
              const effective = price !== null && windowState === 'offPeak' && offPeakEligible(price) ? offPeakPrice(price, offPeakRatioFor(price, ratio)) : price
              records.push({
                at: new Date(at).toISOString(),
                sessionId: candidate.sessionId,
                title: candidate.title,
                provider: route.provider,
                model: route.model,
                uncachedInputTokens: usage.inputTokens,
                cacheReadTokens: usage.cacheReadTokens,
                cacheWriteTokens: usage.cacheWriteTokens,
                outputTokens: usage.outputTokens,
                reasoningTokens: usage.reasoningTokens,
                totalTokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens,
                cost: effective === null ? null : costOf(totals, effective),
                currency: effective === null ? null : effective.currency,
                window: windowState,
              })
            }
          }
          records.sort((left, right) => (left.at < right.at ? 1 : left.at > right.at ? -1 : 0))
          const shown = records.slice(0, limit)
          const currencies = [...new Set(shown.map((row) => row.currency).filter((value) => value !== null))]
          const single = currencies.length === 1
          return {
            available: true,
            records: shown,
            total: records.length,
            truncated: records.length > shown.length,
            sessionsScanned: scannedSessions,
            sessionsMatched: sessions.length,
            partial: sessionsSkippedSlow > 0 || scanTimedOut,
            sessionsSkippedSlow,
            scanTimedOut,
            // Cross-currency rows cannot be added; report per-currency sums instead.
            calls: shown.length,
            tokens: shown.reduce((sum, row) => sum + row.totalTokens, 0),
            cost: single ? Math.round(shown.reduce((sum, row) => sum + (row.cost ?? 0), 0) * 1e6) / 1e6 : null,
            currency: single ? currencies[0] : null,
            currencies,
            prices: { source: prices.source, configured: prices.counts.configured, table: prices.counts.table },
          }
  }

  return {
    id: 'usage',
    title: 'nav.usage',
    order: 50,
    requires: [],
    /**
     * Start-up: load the toggle, subscribe to live events, and kick the first
     * windowed replay without blocking activation. A replay failure never marks
     * the module BLOCKED — the ledger still serves whatever it recorded.
     */
    async init() {
      if (typeof core.onConfigChange === 'function') {
        core.onConfigChange(({ previous, current }) => {
          const keys = [
            'usageBuiltinPrices', 'usageOffPeakRatio', 'usagePeakWindows', 'usagePeakHolidays',
            'usagePriceTablePath', 'usageRetentionDays', 'usageMaxLogBytes', 'usageReplayDays', 'usageReplaySessions',
          ]
          if (keys.some((k) => JSON.stringify(previous?.[k] ?? null) !== JSON.stringify(current?.[k] ?? null))) todayCache = null
        })
      }
      try {
        await storage.ensureLayout()
      } catch (error) {
        log.warn(`创建存储目录失败：${String(error?.message ?? error)}`)
      }
      enabledCache = { value: await readEnabled(), at: Date.now(), loaded: true }
      liveAvailable = subscribeLive()
      if (!enabledCache.value) return
      const capability = replayCapability()
      if (!capability.available) {
        try {
          await markReplayUnavailable(capability.reason)
        } catch (error) {
          log.warn(`记录回放能力缺失失败：${String(error?.message ?? error)}`)
        }
        return
      }
      // Fire and forget: `usage.overview` awaits the in-flight replay.
      void ensureReplayReady().catch(() => {})
    },
    probe: () => {
      const capability = replayCapability()
      if (capability.available && liveAvailable) return { state: 'FULL', detail: '' }
      if (capability.available) return { state: 'PARTIAL', detail: '无法订阅 session/event：只在刷新或重算时回放，页面数据可能滞后' }
      if (liveAvailable) return { state: 'PARTIAL', detail: capability.reason }
      return { state: 'BLOCKED', detail: `${capability.reason}；且无法订阅 session/event` }
    },

    methods: {
      /** Largest log the automatic replay will read, with where the value comes from. */
      'usage.limits.get': async () => limitsView(),
      /**
       * Compatibility shim over configOverrides: stored in the exact same place
       * as `prefs.set({ entries: { usageMaxLogBytes } })` so settings never split.
       */
      'usage.limits.set': async (params) => {
        const p = util.paramsObject(params)
        const raw = p.maxLogBytes
        let next = null
        if (raw !== null && raw !== undefined) {
          if (typeof raw !== 'number' || !Number.isFinite(raw)) throw core.errors.badRequest('上限必须是字节数')
          const value = Math.trunc(raw)
          if (value < 1024 * 1024) throw core.errors.badRequest('上限不能小于 1 MiB')
          if (value > 4 * 1024 * 1024 * 1024) throw core.errors.badRequest('上限不能大于 4 GiB')
          next = value
        }
        await applyUsageMaxLogBytes(next)
        await core.storage
          .audit({ op: 'usage.limits.set', target: 'settings.configOverrides.usageMaxLogBytes', result: 'ok', detail: `maxLogBytes=${next === null ? '(cleared)' : next}` })
          .catch(() => {})
        return limitsView()
      },
      /**
       * One page load: selected day, 30-day trend by provider/model, available
       * days, and the accounting definition the page must display.
       */
      'usage.overview': async (params) => {
        const p = util.paramsObject(params)
        const enabled = await readEnabled()
        const refresh = util.boolParam(p, 'refresh', false)
        let pending = false
        if (enabled) {
          if (refresh) {
            await ensureReplayReady({ mode: 'window', force: true })
          } else {
            // A first pass over a large corpus takes seconds; answer at once and
            // let the page re-ask instead of blocking the first paint.
            const started = ensureReplayReady().catch(() => undefined)
            pending = (await awaitReplayWithin(FIRST_PASS_BUDGET_MS, started)) !== true
          }
        }
        await flushNow()

        const { doc, rejectedDayKeys } = await readDoc()
        const now = new Date()
        const today = util.localDayKey(now)
        const source = sourceState(doc)
        const requestedDate = util.strParam(p, 'date', { required: false, fallback: today, max: 10 })
        const date = requestedDate === 'today' || requestedDate.length === 0 ? today : requestedDate
        if (!util.isLocalDayKey(date)) {
          throw core.errors.badRequest(`非法日期：${date}`, { hint: '必须是真实的本地日期，格式 YYYY-MM-DD（例如 2026-02-30 会被拒绝）' })
        }
        const window = resolveWindow(p, { today, sinceDay: source.sinceDay })
        const trend = rangeView(doc, window.from, window.to)
        const chart = chartRows(trend.providers)
        const availableDays = availableDayKeys(doc).filter(
          (key) => key >= window.retentionStart && (source.sinceDay === null || key >= source.sinceDay),
        )
        const stats = ledgerStats(doc)
        const priceSet = await resolvePriceSet()

        return {
          available: true,
          enabled,
          generatedAt: now.toISOString(),
          updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
          today: { date: today, totals: dayView(doc, today).totals },
          prices: { source: priceSet.source, builtinAsOf: priceSet.builtinAsOf, tablePath: priceSet.tablePath, counts: priceSet.counts },
          peak: peakInfo(now),
          selectedDate: date,
          day: dayBlock(doc, date, source, priceSet),
          trend: {
            from: window.from,
            to: window.to,
            days: windowLength(window.from, window.to),
            series: trend.days,
            totals: trend.totals,
            providers: chart.rows,
            truncated: chart.truncated,
            totalProviders: chart.totalProviders,
            daysWithData: trend.daysWithData,
          },
          availableDays,
          source: sourceState(doc),
          calibration: caliberOf(source),
          stats: {
            retainedDays: stats.dayCount,
            firstDay: stats.firstDay,
            lastDay: stats.lastDay,
            cursorSessions: stats.cursorSessions,
          },
          consistency: {
            invalidDayKeys: rejectedDayKeys.slice(0, 20),
            invalidDayKeyCount: rejectedDayKeys.length,
          },
          truncated: chart.truncated,
          // While the first pass runs the ledger still holds the previous data;
          // the page shows progress instead of presenting it as current.
          pending,
          replay: replayState(),
          partial: replayPartial(source),
        }
      },
      /**
       * Dense calendar for the Usage heatmap: one entry per local day in the
       * requested window (up to retention), with totals and estimated cost.
       * @param {unknown} params
       */
      'usage.calendar': async (params) => {
        const p = util.paramsObject(params)
        const enabled = await readEnabled()
        await flushNow()
        const { doc } = await readDoc()
        const now = new Date()
        const today = util.localDayKey(now)
        const source = sourceState(doc)
        const requested = Math.trunc(util.numParam(p, 'days', { min: 1, max: 730, fallback: 182 }))
        const window = resolveWindow({ days: requested }, { today, sinceDay: source.sinceDay })
        const priceSet = await resolvePriceSet()
        const days = []
        const start = new Date(`${window.from}T12:00:00`)
        const end = new Date(`${window.to}T12:00:00`)
        for (let cursor = start; cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
          const key = util.localDayKey(cursor)
          const view = dayView(doc, key)
          const cost = dayCostSummary(view, priceSet)
          const totals = view.totals
          days.push({
            date: key,
            hasData: view.hasData,
            totals: {
              totalTokens: totals.totalTokens,
              calls: totals.calls,
              uncachedInputTokens: totals.uncachedInputTokens,
              cacheReadTokens: totals.cacheReadTokens,
              cacheWriteTokens: totals.cacheWriteTokens,
              outputTokens: totals.outputTokens,
            },
            cost: cost.cost,
            currency: cost.currency,
            currencies: cost.currencies,
            costByCurrency: cost.costByCurrency,
            priced: cost.priced,
            unpricedCount: cost.unpricedCount,
          })
        }
        const daysWithData = days.filter((day) => day.hasData === true).length
        return {
          available: true,
          enabled,
          generatedAt: now.toISOString(),
          today,
          from: window.from,
          to: window.to,
          retentionDays: window.retentionDays,
          days,
          daysWithData,
          historyReplay: source.historyReplay === true,
          since: source.since ?? null,
          pending: replayPromise !== null,
          peak: peakInfo(now),
          prices: { source: priceSet.source, builtinAsOf: priceSet.builtinAsOf, tablePath: priceSet.tablePath, counts: priceSet.counts },
        }
      },
      /**
       * Pricing overview: resolved price rows, plugin-owned overrides, peak
       * settings, and ledger routes that still have no price.
       */
      'usage.prices': async () => {
        const priceSet = await resolvePriceSet()
        const { list: overrides, error: overridesError } = await priceOverridesStatus()
        const fallback = pricingFallback(priceSet.prices)
        const resolve = priceResolver(priceSet.prices, fallback)
        let doc = null
        try {
          const read = await readDoc()
          doc = read.doc
        } catch {
          doc = null
        }
        const today = util.localDayKey(new Date())
        const retentionStart = util.localDayKey(util.daysAgo(retentionDays() - 1))
        const unpricedMap = new Map()
        const days = doc !== null && typeof doc === 'object' && doc.days !== null && typeof doc.days === 'object' ? doc.days : {}
        for (const [dayKey, day] of Object.entries(days)) {
          if (!util.isLocalDayKey(dayKey) || dayKey < retentionStart || dayKey > today || day === null || typeof day !== 'object') continue
          for (const [providerName, models] of Object.entries(day)) {
            if (models === null || typeof models !== 'object') continue
            for (const [modelName, bucket] of Object.entries(models)) {
              const tokens = totalsOf(bucket)
              if (tokens.totalTokens <= 0) continue
              if (resolve(providerName, modelName) !== null) continue
              const key = `${providerName}|${modelName}`
              const current = unpricedMap.get(key) ?? { provider: providerName, model: modelName, tokens: 0, calls: 0 }
              current.tokens += tokens.totalTokens
              current.calls += tokens.calls
              unpricedMap.set(key, current)
            }
          }
        }
        const unpricedAll = [...unpricedMap.values()].sort((left, right) => right.tokens - left.tokens)
        const unpriced = unpricedAll.slice(0, 30)
        const entries = priceSet.prices.slice(0, 120).map((entry) => ({
          model: entry.model,
          ...(entry.provider === undefined ? {} : { provider: entry.provider }),
          currency: entry.currency,
          input: entry.input,
          output: entry.output,
          cacheRead: entry.cacheRead ?? entry.input,
          cacheWrite: entry.cacheWrite ?? entry.input,
          ...(entry.offPeak === undefined ? {} : { offPeak: entry.offPeak }),
          ...(entry.offPeakRatio === undefined ? {} : { offPeakRatio: entry.offPeakRatio }),
          origin: entry.origin ?? 'configured',
        }))
        return {
          available: true,
          generatedAt: new Date().toISOString(),
          source: priceSet.source,
          builtinAsOf: priceSet.builtinAsOf,
          tablePath: priceSet.tablePath,
          tableReason: priceSet.tableReason,
          counts: priceSet.counts,
          totalEntries: priceSet.prices.length,
          entries,
          overrides,
          overridesError: overridesError,
          unpriced,
          totalUnpriced: unpricedAll.length,
          peak: peakInfo(new Date()),
          outlierFactor: Number(core.config?.usageOutlierFactor ?? 3),
          retentionDays: retentionDays(),
        }
      },
      /**
       * Add/update or remove one plugin-owned price override. Validated with the
       * same units/rules as config.usagePrices (per million tokens).
       * The read-modify-write runs inside storage.updateState's lock so concurrent
       * writes never lose overrides, and corrupt stored overrides abort the write
       * instead of being replaced by an empty baseline.
       * @param {unknown} params
       */
      'usage.prices.set': async (params) => {
        const p = util.paramsObject(params)
        const action = util.strParam(p, 'action', { required: true, max: 20 })
        let saved = []
        let auditTarget = ''
        const auditDetail = action
        try {
          await core.storage.updateState((draft) => {
            const pricing = draft.pricing !== null && typeof draft.pricing === 'object' && !Array.isArray(draft.pricing) ? draft.pricing : {}
            const current = pricing.overrides === undefined || pricing.overrides === null
              ? []
              : normalizePriceOverrides(pricing.overrides)
            const sameKey = (entry, provider, model, currency) =>
              entry.model === model
              && (entry.provider ?? undefined) === (provider === undefined || provider === '' ? undefined : provider)
              && (currency === undefined || (entry.currency ?? 'USD') === currency)
            let next
            if (action === 'upsert') {
              const single = normalizePriceOverrides([p.entry])[0]
              next = current.filter((entry) => !sameKey(entry, single.provider, single.model, undefined))
              next.push(single)
              auditTarget = `${single.provider ?? '*'}|${single.model}|${single.currency}`
            } else if (action === 'delete') {
              const model = util.strParam(p, 'model', { required: true, max: 200 }).trim()
              // Omitting provider targets ONLY the model-only (unscoped) override;
              // omitting currency matches the entry regardless of currency (at
              // most one entry per provider+model is allowed anyway).
              const provider = p.provider === undefined || p.provider === null ? undefined : util.strParam(p, 'provider', { max: 120 }).trim()
              const currency = p.currency === undefined || p.currency === null ? undefined : util.strParam(p, 'currency', { max: 8 })
              next = current.filter((entry) => !sameKey(entry, provider, model, currency))
              auditTarget = `${provider ?? '*'}|${model}${currency ? `|${currency}` : ''}`
            } else {
              throw core.errors.badRequest('未知价格操作', { hint: '支持 upsert / delete' })
            }
            saved = normalizePriceOverrides(next)
            draft.pricing = { ...pricing, overrides: saved }
            return draft
          })
        } catch (error) {
          if (error && typeof error.code === 'string') throw error
          throw core.errors.badRequest(String(error?.message ?? error))
        }
        todayCache = null
        try {
          await core.storage.audit({ op: 'usage.prices.set', target: auditTarget, result: 'ok', detail: auditDetail })
        } catch (auditError) {
          log.warn(`价格覆盖审计写入失败：${String(auditError?.message ?? auditError)}`)
        }
        return { available: true, overrides: saved }
      },
      /** Compact figures for the Overview page and the diagnostics module. */
      'usage.summary': async () => {
        const enabled = await readEnabled()
        let pending = false
        if (enabled) {
          const started = ensureReplayReady().catch(() => undefined)
          pending = (await awaitReplayWithin(FIRST_PASS_BUDGET_MS, started)) !== true
        }
        await flushNow()
        const { doc, rejectedDayKeys } = await readDoc()
        const now = new Date()
        const today = util.localDayKey(now)
        const totals = dayView(doc, today).totals
        const source = sourceState(doc)
        const stats = ledgerStats(doc)
        return {
          available: true,
          enabled,
          date: today,
          updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
          calls: totals.calls,
          totalTokens: totals.totalTokens,
          billedInputTokens: totals.billedInputTokens,
          uncachedInputTokens: totals.uncachedInputTokens,
          outputTokens: totals.outputTokens,
          cacheReadTokens: totals.cacheReadTokens,
          cacheWriteTokens: totals.cacheWriteTokens,
          historyReplay: source.historyReplay,
          since: source.since,
          sinceDay: source.sinceDay,
          source,
          retentionDays: retentionDays(),
          consistency: {
            dayCount: stats.dayCount,
            firstDay: stats.firstDay,
            lastDay: stats.lastDay,
            cursorSessions: stats.cursorSessions,
            invalidDayKeyCount: rejectedDayKeys.length,
          },
          pending,
          replay: replayState(),
          partial: replayPartial(source),
        }
      },
      /**
       * Clear and rebuild the ledger from recorded sessions. Serialized and
       * audited; `mode: 'full'` ignores the replay-day window.
       */
      'usage.recompute': async (params) => {
        const p = util.paramsObject(params)
        const mode = util.strParam(p, 'mode', { required: false, fallback: 'window', max: 16 })
        if (mode !== 'full' && mode !== 'window') {
          throw core.errors.badRequest(`未知重算模式：${mode}`, { hint: "mode 只能是 'full' 或 'window'" })
        }
        if (!(await readEnabled())) throw core.errors.conflict('统计已停用，无法重算', { hint: '先启用统计' })
        const result = await serializedRecompute(mode)
        if (result.ok !== true) {
          await storage.audit({ op: 'usage.recompute', target: mode, result: 'failed', detail: String(result.reason ?? '') }).catch(() => {})
          throw core.errors.notReady(`重算失败：${result.reason ?? '未知原因'}`)
        }
        await storage
          .audit({
            op: 'usage.recompute',
            target: mode,
            result: 'ok',
            detail: `sessions=${result.sessions} counted=${result.counted} days=${result.days} calls=${result.calls}`,
          })
          .catch(() => {})
        return result
      },
      /** Turn collection on or off. Disabling keeps recorded data untouched. */
      'usage.setEnabled': async (params) => {
        const p = util.paramsObject(params)
        if (p.enabled === undefined) throw core.errors.badRequest('缺少参数：enabled', { hint: 'enabled 必须是布尔值' })
        const enabled = util.boolParam(p, 'enabled')
        const previous = await readEnabled()
        await writeEnabled(enabled)
        todayCache = null
        await storage.audit({ op: 'usage.setEnabled', target: enabled ? 'on' : 'off', result: 'ok' }).catch(() => {})
        if (enabled && previous !== true) {
          // Freshly enabled: catch up on the replay window.
          void ensureReplayReady({ force: true }).catch(() => {})
        }
        if (!enabled) {
          pending = new Map()
          if (flushTimer !== null) {
            clearTimeout(flushTimer)
            flushTimer = null
          }
        }
        return { available: true, enabled }
      },
      /**
       * Per-provider usage over a window, with each provider's models and an
       * optional cost column (`usagePrices`).
       * @param {unknown} params
       */
      'usage.byProvider': async (params) => {
        const p = util.paramsObject(params)
        const usage = await windowUsage({ days: p.days, refresh: util.boolParam(p, 'refresh', false) })
        return { ...usage, grouped: 'provider' }
      },
      /**
       * Per-model usage over the same window: which model consumed how much across
       * providers, and which providers it ran on.
       * @param {unknown} params
       */
      'usage.byModel': async (params) => {
        const p = util.paramsObject(params)
        const usage = await windowUsage({ days: p.days, refresh: util.boolParam(p, 'refresh', false) })
        return { ...usage, grouped: 'model' }
      },
      /**
       * The most recent individual model calls, newest first: one row per
       * `assistant/message` that carried usage. This is the "usage records" view —
       * the plugin's own ledger aggregates by day, so the rows are rebuilt from
       * session logs on demand rather than stored per call.
       *
       * The scan is bounded twice: only the `usageRecordsSessions` most recently
       * active sessions are read, and only `limit` rows are returned. A caller
       * therefore always gets an honest subset rather than a partial scan of
       * everything.
       * @param {unknown} params
       */
      'usage.records': async (params) => {
        const p = util.paramsObject(params)
        const days = Math.trunc(util.numParam(p, 'days', { min: 1, max: 90, fallback: 1 }))
        const limit = Math.trunc(util.numParam(p, 'limit', { min: 1, max: 200, fallback: 50 }))
        const sessionCap = Math.trunc(util.numParam({ value: core.config?.usageRecordsSessions }, 'value', { min: 1, max: 200, fallback: 20 }))
        const memoKey = `${days}:${limit}:${sessionCap}`
        const nowMs = Date.now()
        const hit = recordsMemo.get(memoKey)
        if (hit !== undefined && nowMs - hit.at < RECORDS_MEMO_TTL_MS) {
          return { ...hit.value, cached: true }
        }
        const inflightHit = recordsInflight.get(memoKey)
        if (inflightHit !== undefined) return inflightHit
        const task = usageRecordsImpl(days, limit, sessionCap).then(
          (value) => {
            recordsMemo.set(memoKey, { at: Date.now(), value })
            while (recordsMemo.size > RECORDS_MEMO_MAX) recordsMemo.delete(recordsMemo.keys().next().value)
            recordsInflight.delete(memoKey)
            return value
          },
          (err) => {
            recordsInflight.delete(memoKey)
            throw err
          },
        )
        recordsInflight.set(memoKey, task)
        return task
      },
      /**
       * Today's totals plus the estimated cost and the current peak state. The
       * left-bottom chip polls this; the answer is cached for `TODAY_TTL_MS`
       * because a ledger read is a file read and the chip ticks every minute.
       * @param {unknown} params
       */
      'usage.today': async (params) => {
        const p = util.paramsObject(params)
        const now = new Date()
        const today = util.localDayKey(now)
        const force = util.boolParam(p, 'refresh', false)
        if (!force && todayCache !== null && todayCache.day === today && now.getTime() - todayCache.at < TODAY_TTL_MS) {
          return todayCache.value
        }
        await flushNow()
        const { doc } = await readDoc()
        const view = dayView(doc, today)
        const priceSet = await resolvePriceSet()
        const summary = dayCostSummary(view, priceSet)
        const enabledNow = await readEnabled()
        const value = {
          available: true,
          enabled: enabledNow,
          date: today,
          totals: view.totals,
          costMethod: summary.costMethod,
          offPeakShare: summary.offPeakShare,
          classifiedShare: summary.classifiedShare,
          calls: view.totals.calls,
          cost: summary.cost,
          currencies: summary.currencies,
          breakdown: summary.breakdown,
          currency: summary.currency,
          priced: summary.priced,
          unpricedCount: summary.unpricedCount,
          prices: { source: priceSet.source, builtinAsOf: priceSet.builtinAsOf, tablePath: priceSet.tablePath },
          peak: peakInfo(now),
          note: '峰/谷按事件时间分别计价；未拆分的历史日重算后会补齐',
        }
        todayCache = { day: today, at: now.getTime(), value }
        return value
      },
      /**
       * Ledger self-check for the diagnostics page (spec §5.4.6): whether the
       * document is readable, whether any unprunable day bucket slipped in, and
       * whether history replay / live capture are actually available.
       */
      'usage.diagnose': async () => {
        const enabled = await readEnabled()
        let doc
        let rejectedDayKeys
        try {
          const loaded = await readDoc()
          doc = loaded.doc
          rejectedDayKeys = loaded.rejectedDayKeys
        } catch (error) {
          return {
            available: false,
            reason: `用量台账不可读：${String(error?.message ?? error)}`,
            hint: '删除 usage-ledger.json 后重新触发回放即可重建（历史用量会重新从会话日志回放）',
          }
        }
        const now = new Date()
        const stats = ledgerStats(doc)
        const source = sourceState(doc)
        const issues = []
        if (rejectedDayKeys.length > 0) {
          issues.push({
            code: 'invalid-day-keys',
            severity: 'warn',
            detail: `台账里有 ${rejectedDayKeys.length} 个非法日期键（例如 ${rejectedDayKeys.slice(0, 3).join(', ')}），已忽略并在下次写入时清除`,
          })
        }
        if (stats.firstDay !== null && stats.firstDay < util.localDayKey(util.daysAgo(retentionDays() - 1))) {
          issues.push({
            code: 'stale-days',
            severity: 'warn',
            detail: `台账里仍有早于保留期（${retentionDays()} 天）的日期 ${stats.firstDay}，下次写入会剪枝`,
          })
        }
        if (!source.capable) {
          issues.push({ code: 'no-history-replay', severity: 'warn', detail: source.sinceReason ?? '宿主不支持历史回放' })
        } else if (source.status === 'failed') {
          issues.push({ code: 'replay-failed', severity: 'warn', detail: source.lastError ?? '上次回放失败' })
        }
        if (!liveAvailable) {
          issues.push({ code: 'no-live-capture', severity: 'warn', detail: '未能订阅 session/event：只能依赖回放，刷新频率下降' })
        }
        if (enabled && stats.cursorSessions === 0 && stats.dayCount === 0) {
          issues.push({ code: 'empty-ledger', severity: 'info', detail: '台账还是空的：启用后尚未记录到带 usage 的模型调用' })
        }
        return {
          available: true,
          enabled,
          ok: issues.filter((issue) => issue.severity !== 'info').length === 0,
          issues,
          stats,
          rejectedDayKeys: rejectedDayKeys.slice(0, 50),
          retentionDays: retentionDays(),
          replayWindowDays: replayDays(),
          replaySessionLimit: replaySessionLimit(),
          source,
          liveCapture: liveAvailable,
          generatedAt: now.toISOString(),
        }
      },
    },
  }
}
