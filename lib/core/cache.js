/**
 * Read-through cache for expensive, read-only derivations.
 *
 * Guarantees:
 * - an entry is fresh until `ttlMs` after it was stored and is evicted
 *   least-recently-used once `maxEntries` is exceeded;
 * - concurrent `resolve()` calls for one key share a single factory promise, so
 *   overlapping page loads never run the same scan twice;
 * - a rejected factory is never stored, so the next caller retries;
 * - `resolve()` returns `{ value, cached, ageMs }` and never mutates the stored
 *   value, so callers can add response-only fields on a copy.
 *
 * A `ttlMs` of 0 disables storing (every call runs the factory); it is the
 * deployment escape hatch for a cache that must never serve stale data.
 *
 * @module dsh-agent-control-center/core/cache
 */

/** Fallback entry lifetime for modules that do not pass one. */
export /** Upper bound on one factory run; a hung factory must not pin the key. */
const DEFAULT_FACTORY_TIMEOUT_MS = 30_000

const DEFAULT_TTL_MS = 30_000
/** Fallback LRU bound. Keys are one per parameter combination, never unbounded. */
export const DEFAULT_MAX_ENTRIES = 32
/** Hard cap so a misconfiguration cannot pin memory for an hour. */
const MAX_TTL_MS = 3_600_000
/** Hard cap on the LRU bound. */
const MAX_ENTRIES_CAP = 1000
/** Delay before a start-up warm-up begins: activation and route mounting finish first. */
export const WARMUP_DELAY_MS = 200

/**
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInt(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/**
 * Resolve one module's cache lifetime from the plugin config.
 *
 * `config.cacheTtlMs` may be a plain number (every cached module) or an object
 * keyed by module id (`{ tools: 30000, diagnostics: 60000 }`), which lets an
 * operator tune the cached modules separately. 0 disables caching.
 *
 * @param {Record<string, any> | undefined} config plugin row config
 * @param {string} moduleId module id the object form is keyed by
 * @param {number} fallback module default when the config carries no value
 * @returns {number} a value in [0, 3600000]
 */
export function resolveCacheTtlMs(config, moduleId, fallback) {
  const raw = config === undefined || config === null ? undefined : config.cacheTtlMs
  /** @type {unknown} */
  let value
  if (typeof raw === 'number') value = raw
  else if (raw !== null && typeof raw === 'object' && typeof (/** @type {Record<string, unknown>} */ (raw))[moduleId] === 'number') {
    value = /** @type {Record<string, unknown>} */ (raw)[moduleId]
  }
  if (typeof value !== 'number') return clampInt(fallback, DEFAULT_TTL_MS, 0, MAX_TTL_MS)
  return clampInt(value, fallback, 0, MAX_TTL_MS)
}

/**
 * Copy a resolved value into a response, adding only the two additive cache
 * fields. The stored value is never mutated, so a cache hit cannot leak one
 * caller's decoration into the next.
 * @param {{ value: any, cached: boolean, ageMs: number }} resolved
 * @returns {any}
 */
export function withCacheMeta(resolved) {
  const value = resolved.value
  const ageMs = Math.max(0, Math.trunc(typeof resolved.ageMs === 'number' ? resolved.ageMs : 0))
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return { ...value, cached: resolved.cached === true, cacheAgeMs: ageMs }
  }
  return { value, cached: resolved.cached === true, cacheAgeMs: ageMs }
}

/**
 * Run a start-up warm-up after activation without blocking it and without
 * keeping the process alive. The task owns its error handling: a failed warm-up
 * must log and leave the cache cold, never surface as an unhandled rejection.
 * @param {() => void | Promise<void>} task
 * @param {number} [delayMs] defaults to {@link WARMUP_DELAY_MS}; 0 runs next tick
 * @returns {void}
 */
export function scheduleWarmup(task, delayMs = WARMUP_DELAY_MS) {
  const timer = setTimeout(() => {
    void Promise.resolve().then(task)
  }, Math.max(0, Math.trunc(typeof delayMs === 'number' && Number.isFinite(delayMs) ? delayMs : WARMUP_DELAY_MS)))
  if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
}

/**
 * @typedef {{ value: any, storedAt: number, expiresAt: number }} CacheEntry
 * @typedef {{
 *   ttlMs?: number | (() => number),
 *   maxEntries?: number,
 *   now?: () => number,
 *   label?: string,
 *   factoryTimeoutMs?: number,
 * }} CacheOptions
 * // `factoryTimeoutMs` is clamped to [1, DEFAULT_FACTORY_TIMEOUT_MS]: it can only
 * // shorten the wait, never outlive the built-in ceiling.
 * @typedef {{ force?: boolean, ttlMs?: number, shouldCache?: (value: any) => boolean }} ResolveOptions
 */

/**
 * Create one bounded cache instance.
 * @param {CacheOptions} [options]
 * @returns {{
 *   get: (key: string) => any,
 *   set: (key: string, value: any) => any,
 *   delete: (key: string) => boolean,
 *   clear: () => void,
 *   stats: () => Record<string, any>,
 *   resolve: (key: string, factory: () => Promise<any> | any, options?: ResolveOptions) => Promise<{ value: any, cached: boolean, ageMs: number }>,
 * }}
 */
export function createCache(options = {}) {
  const ttlSource = typeof options.ttlMs === 'function' ? options.ttlMs : () => options.ttlMs
  const currentTtl = () => clampInt(ttlSource(), DEFAULT_TTL_MS, 0, MAX_TTL_MS)
  const maxEntries = clampInt(options.maxEntries, DEFAULT_MAX_ENTRIES, 1, MAX_ENTRIES_CAP)
  const now = typeof options.now === 'function' ? options.now : Date.now
  const factoryTimeoutMs = clampInt(options.factoryTimeoutMs, DEFAULT_FACTORY_TIMEOUT_MS, 1, DEFAULT_FACTORY_TIMEOUT_MS)
  const label = typeof options.label === 'string' && options.label.length > 0 ? options.label : 'cache'
  /** @type {Map<string, CacheEntry>} */
  const entries = new Map()
  /** @type {Map<string, Promise<{ value: any, cached: boolean, ageMs: number }>>} */
  const inflight = new Map()
  /** Per-key invalidation counter: a computation started before a delete must not repopulate. */
  /** @type {Map<string, number>} */
  const keyEpoch = new Map()
  /** Bumped by clear(); invalidates every in-flight computation. */
  let generation = 0
  const counters = { hits: 0, misses: 0, coalesced: 0, factoryRuns: 0, errors: 0, evictions: 0 }

  /** Drop expired entries (bounded scan: the map is small by construction). */
  function pruneExpired() {
    const ttl = currentTtl()
    const at = now()
    for (const [key, entry] of entries) {
      if (ttl <= 0 || entry.expiresAt <= at || (entry.storedAt !== undefined && at - entry.storedAt >= ttl)) entries.delete(key)
    }
  }

  /**
   * Fresh entry or undefined, moving a hit to the most-recently-used position.
   * @param {string} key
   * @returns {CacheEntry | undefined}
   */
  function entryOf(key) {
    const entry = entries.get(key)
    if (entry === undefined) return undefined
    const ttl = currentTtl()
    const at = now()
    if (ttl <= 0 || entry.expiresAt <= at || at - entry.storedAt >= ttl) {
      entries.delete(key)
      return undefined
    }
    entries.delete(key)
    entries.set(key, entry)
    return entry
  }

  /** @param {string} key @returns {any} */
  function get(key) {
    const entry = entryOf(key)
    if (entry === undefined) {
      counters.misses += 1
      return undefined
    }
    counters.hits += 1
    return entry.value
  }

  /**
   * @param {string} key
   * @param {any} value
   * @param {number} [entryTtlMs] per-entry lifetime override
   * @returns {any} the stored value
   */
  function set(key, value, entryTtlMs) {
    const ttlMs = currentTtl()
    const effectiveTtl = entryTtlMs === undefined ? ttlMs : clampInt(entryTtlMs, ttlMs, 0, MAX_TTL_MS)
    if (effectiveTtl <= 0) return value
    pruneExpired()
    const storedAt = now()
    entries.delete(key)
    entries.set(key, { value, storedAt, expiresAt: storedAt + effectiveTtl })
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next()
      if (oldest.done === true) break
      entries.delete(oldest.value)
      counters.evictions += 1
    }
    return value
  }

  /** @param {string} key @returns {boolean} */
  function deleteEntry(key) {
    keyEpoch.set(key, (keyEpoch.get(key) ?? 0) + 1)
    return entries.delete(key)
  }

  function clear() {
    generation += 1
    entries.clear()
  }

  /** @returns {Record<string, any>} */
  function stats() {
    return {
      label,
      entries: entries.size,
      hits: counters.hits,
      misses: counters.misses,
      coalesced: counters.coalesced,
      factoryRuns: counters.factoryRuns,
      errors: counters.errors,
      evictions: counters.evictions,
      inflight: inflight.size,
      ttlMs: currentTtl(),
      maxEntries,
    }
  }

  /**
   * Read through the cache, coalescing concurrent calls for the same key.
   * @param {string} key
   * @param {() => Promise<any> | any} factory produces the value on a miss
   * @param {ResolveOptions} [resolveOptions]
   * @returns {Promise<{ value: any, cached: boolean, ageMs: number }>}
   */
  async function resolve(key, factory, resolveOptions = {}) {
    const force = resolveOptions.force === true
    if (!force) {
      const entry = entryOf(key)
      if (entry !== undefined) {
        counters.hits += 1
        return { value: entry.value, cached: true, ageMs: Math.max(0, now() - entry.storedAt) }
      }
    }
    const pending = inflight.get(key)
    if (pending !== undefined) {
      counters.misses += 1
      counters.coalesced += 1
      return pending
    }
    counters.misses += 1
    counters.factoryRuns += 1
    const startedGeneration = generation
    const startedEpoch = keyEpoch.get(key) ?? 0
    /** @type {{ resolve: (value: { value: any, cached: boolean, ageMs: number }) => void, reject: (error: unknown) => void }} */
    let settle
    /** @type {Promise<{ value: any, cached: boolean, ageMs: number }>} */
    const shared = new Promise((resolve, reject) => {
      settle = { resolve, reject }
    })
    // Register before scheduling the factory: a synchronously throwing factory
    // must not leave a stale in-flight promise behind.
    inflight.set(key, shared)
    // A factory that never settles would otherwise hold this key forever and
    // every later caller would await a promise nobody completes.
    const guard = setTimeout(() => {
      if (inflight.get(key) !== shared) return
      inflight.delete(key)
      counters.errors += 1
      // Bump the key epoch so the abandoned factory, when it finally returns,
      // fails the staleness check instead of overwriting the fresh value a
      // retry has already stored. Without this the slower run wins the race.
      keyEpoch.set(key, (keyEpoch.get(key) ?? 0) + 1)
      settle.reject(new Error(`缓存工厂超时（${factoryTimeoutMs} ms）：${key}`))
    }, factoryTimeoutMs)
    // Deliberately referenced: this timer is the only thing that ever settles
    // `shared`. Unref'ing it lets the event loop drain with the promise still
    // pending — the caller then waits forever and `node --test` reports
    // "Promise resolution is still pending but the event loop has already
    // resolved". The cost is staying alive up to `factoryTimeoutMs`, which is
    // what a timeout is for.
    void Promise.resolve()
      .then(() => factory())
      .then((value) => {
        let cacheable = true
        if (typeof resolveOptions.shouldCache === 'function') {
          try {
            cacheable = resolveOptions.shouldCache(value) !== false
          } catch {
            // A predicate failure means "do not cache", never a lost result.
            cacheable = false
          }
        }
        if (cacheable && startedGeneration === generation && startedEpoch === (keyEpoch.get(key) ?? 0)) {
          set(key, value, resolveOptions.ttlMs)
        }
        settle.resolve({ value, cached: false, ageMs: 0 })
      }, (error) => {
        counters.errors += 1
        settle.reject(error)
      })
      .finally(() => {
        clearTimeout(guard)
        if (inflight.get(key) === shared) inflight.delete(key)
      })
    return shared
  }

  return { get, set, delete: deleteEntry, clear, stats, resolve }
}
