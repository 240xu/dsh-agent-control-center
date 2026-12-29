/**
 * Bounded, single-flight wrapper around `sessionQuery.listSessions(signal)`.
 *
 * Why: on profiles with thousands of persisted sessions `listSessions()` lists
 * and clones every header from persistence, which under disk/swap pressure can
 * stall for tens of seconds. Callers that await it without a timeout (overview
 * card, cwd discovery, diagnostics) freeze with them, and concurrent callers
 * each start another expensive listing.
 *
 * Behavior per `sessionQuery` instance (WeakMap-keyed, so tests/hosts isolate):
 * - concurrent callers share ONE underlying `listSessions` request;
 * - every caller gets a bounded timeout (`timeoutMs`) via a ref'd timer that is
 *   always cleared in `finally` (never unref'd, so it always fires on a hang);
 * - on timeout the underlying request is NOT killed blindly: it is allowed to
 *   finish in the background and seeds `memo` so the next call returns
 *   immediately from cache (`ttlMs`);
 * - an optional AbortController signal is passed to `listSessions(signal)` so a
 *   host that honors abort cancels work on timeout.
 */

/** @type {WeakMap<object, { memo: { at: number, records: any[] } | null, inflight: Promise<any[]> | null }>} */
const STATE_BY_SERVICE = new WeakMap()

function stateFor(service) {
  let state = STATE_BY_SERVICE.get(service)
  if (!state) {
    state = { memo: null, inflight: null }
    STATE_BY_SERVICE.set(service, state)
  }
  return state
}

/**
 * @param {object} service sessionQuery-like object with `listSessions`
 * @param {{ timeoutMs?: number, ttlMs?: number }} [options]
 * @returns {Promise<any[]>} resolves with the array of session records or rejects on error/timeout
 */
export function listSessionsBounded(service, options = {}) {
  if (!service || typeof service.listSessions !== 'function') {
    return Promise.reject(Object.assign(new Error('sessionQuery.listSessions unavailable'), { code: 'unavailable' }))
  }
  const timeoutMs = Math.max(100, Math.min(120_000, Number(options.timeoutMs) || 5000))
  const ttlMs = Math.max(0, Math.min(600_000, Number(options.ttlMs ?? 30_000)))
  const state = stateFor(service)
  const now = Date.now()
  if (state.memo !== null && ttlMs > 0 && now - state.memo.at < ttlMs) {
    return Promise.resolve(state.memo.records)
  }

  if (state.inflight === null) {
    const controller = new AbortController()
    state.inflight = Promise.resolve()
      .then(() => service.listSessions(controller.signal))
      .then((records) => {
        const list = Array.isArray(records) ? records : []
        state.memo = { at: Date.now(), records: list }
        return list
      })
      .finally(() => {
        state.inflight = null
      })
    // Prevent unhandled rejection from the shared background task after callers time out.
    state.inflight.catch(() => {})
  }

  const inflight = state.inflight
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`sessionQuery.listSessions timed out after ${timeoutMs} ms`), { code: 'timeout' }))
    }, timeoutMs)
  })
  return Promise.race([inflight, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}
