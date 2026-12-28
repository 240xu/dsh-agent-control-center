/**
 * Module D (usage) contract: real collection from `assistant/message` usage,
 * idempotent replay (the same event never counts twice), local-day buckets with
 * strict date-key validation, retention pruning, unknown routing, and the
 * degraded mode where the host cannot replay history at all.
 *
 * Every test uses a temporary storage home and a fake `sessionQuery`; none
 * touches the real `$DSH_HOME` or a real session.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createUsageModule from '../lib/modules/d-usage.js'
import { isLocalDayKey, localDayKey } from '../lib/core/util.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** @param {Date} date @param {number} offset @returns {number} local noon of a day */
function localNoon(date, offset = 0) {
  const copy = new Date(date.getTime())
  copy.setDate(copy.getDate() + offset)
  copy.setHours(12, 0, 0, 0)
  return copy.getTime()
}

/** @param {number} seq @param {string} provider @param {string} model @param {number} time */
function routeEvent(seq, provider, model, time) {
  return { type: 'request/header', seq, time, data: { header: { config: { provider, model } }, reason: 'initial' } }
}

/**
 * One recorded model call. `usage` follows `TokenUsage` exactly:
 * `inputTokens` is uncached input only.
 * @param {number} seq
 * @param {number} time
 * @param {{ inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, reasoningTokens?: number }} usage
 */
function callEvent(seq, time, usage) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [] },
      stream: [],
      usage: {
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
        ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
        ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
      },
    },
  }
}

/**
 * @param {Record<string, { createdAt: number, events: readonly unknown[], inheritedEventCount?: number }>} sessions
 */
function fakeSessionQuery(sessions) {
  return {
    async listSessions() {
      return Object.entries(sessions).map(([id, session]) => ({ header: { id, createdAt: session.createdAt }, live: true, persisted: true }))
    },
    async readSession(id) {
      const session = sessions[id]
      if (session === undefined) {
        throw Object.assign(new Error(`session not found: ${id}`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      }
      return { session: { id, createdAt: session.createdAt }, inheritedEventCount: session.inheritedEventCount ?? 0, events: session.events }
    },
  }
}

/**
 * Build one module over a throwaway home. `services` is the fake host surface;
 * a live `session/event` bus is always provided so capture can be exercised.
 * @param {{ home: string, services?: Record<string, unknown>, config?: Record<string, unknown> }} options
 */
function buildUsage(options) {
  const listeners = []
  const ctx = fakeCtx({ services: options.services ?? {} })
  ctx.on = (name, handler) => {
    if (name !== 'session/event') return () => {}
    listeners.push(handler)
    return () => {
      const index = listeners.indexOf(handler)
      if (index >= 0) listeners.splice(index, 1)
    }
  }
  const config = normalizeConfig(testConfig({ storageDir: path.join(options.home, 'acc'), ...(options.config ?? {}) }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  const module = createUsageModule(core)
  return {
    module,
    core,
    config,
    /** @param {{ id: string }} session @param {unknown} event */
    emit(session, event) {
      for (const listener of [...listeners]) listener(session, event)
    },
    listenerCount: () => listeners.length,
    ledgerPath: core.storage.paths.ledger,
  }
}

/** @param {string} file @returns {Promise<Record<string, any>>} */
async function readLedgerFile(file) {
  return JSON.parse(await readFile(file, 'utf8'))
}

/**
 * Two calls on one day, one provider/model, plus one cached call:
 * billed input = 100 + 40 + 10 = 150 for call 1; total = 150 + 30 = 180.
 * @param {number} time
 */
function mixedSessionEvents(time) {
  return [
    routeEvent(0, 'deepseek', 'deepseek-chat', time),
    callEvent(1, time, { inputTokens: 100, outputTokens: 30, cacheReadTokens: 40, cacheWriteTokens: 10 }),
    callEvent(2, time, { inputTokens: 5, outputTokens: 7, cacheReadTokens: 1 }),
  ]
}

/* -------------------------------------------------------------------------- */
/* Collection and idempotency                                                 */
/* -------------------------------------------------------------------------- */

test('usage: cold-start replay folds one day by provider and model with the documented token accounting', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    services: {
      sessionQuery: fakeSessionQuery({
        s1: { createdAt: now - 60_000, events: mixedSessionEvents(localNoon(new Date())) },
      }),
    },
  })
  await env.module.init()
  const overview = await env.module.methods['usage.overview']({})

  assert.equal(overview.available, true)
  assert.equal(overview.enabled, true)
  // 105 uncached input, 41 cache read, 10 cache write, 37 output, 2 calls.
  assert.deepEqual(
    {
      calls: overview.today.totals.calls,
      uncachedInputTokens: overview.today.totals.uncachedInputTokens,
      cacheReadTokens: overview.today.totals.cacheReadTokens,
      cacheWriteTokens: overview.today.totals.cacheWriteTokens,
      outputTokens: overview.today.totals.outputTokens,
    },
    { calls: 2, uncachedInputTokens: 105, cacheReadTokens: 41, cacheWriteTokens: 10, outputTokens: 37 },
  )
  // billed input = 105 + 41 + 10; total = billed input + output.
  assert.equal(overview.today.totals.billedInputTokens, 156)
  assert.equal(overview.today.totals.totalTokens, 193)
  assert.equal(overview.day.date, localDayKey())
  assert.equal(overview.trend.providers.length, 1)
  assert.equal(overview.trend.providers[0].provider, 'deepseek')
  assert.equal(overview.trend.providers[0].models[0].model, 'deepseek-chat')
  assert.equal(overview.trend.providers[0].models[0].totals.calls, 2)
  // Chart shares are computed server-side so the CSS bars need no math.
  assert.equal(overview.trend.providers[0].share, 1)
  assert.equal(overview.trend.providers[0].models[0].share, 1)
  assert.deepEqual(overview.availableDays, [localDayKey()])
  assert.equal(overview.source.historyReplay, true)
  assert.equal(overview.source.since, null)
  assert.equal(overview.calibration.totalTokens, 'uncachedInputTokens+cacheReadTokens+cacheWriteTokens+outputTokens')
  assert.equal(overview.calibration.includesDeletedSessions, true)
})

test('usage: replaying the same events twice never doubles the ledger', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    services: {
      sessionQuery: fakeSessionQuery({
        s1: { createdAt: now - 60_000, events: mixedSessionEvents(localNoon(new Date())) },
        s2: {
          createdAt: now - 30_000,
          events: [routeEvent(0, 'acme', 'acme-1', localNoon(new Date())), callEvent(1, localNoon(new Date()), { inputTokens: 9, outputTokens: 3 })],
        },
      }),
    },
  })
  await env.module.init()
  const first = await env.module.methods['usage.overview']({ refresh: true })
  const second = await env.module.methods['usage.overview']({ refresh: true })
  const third = await env.module.methods['usage.summary']()

  const expected = { calls: 3, uncachedInputTokens: 114, cacheReadTokens: 41, cacheWriteTokens: 10, outputTokens: 40 }
  for (const view of [first, second]) {
    assert.deepEqual(
      {
        calls: view.today.totals.calls,
        uncachedInputTokens: view.today.totals.uncachedInputTokens,
        cacheReadTokens: view.today.totals.cacheReadTokens,
        cacheWriteTokens: view.today.totals.cacheWriteTokens,
        outputTokens: view.today.totals.outputTokens,
      },
      expected,
    )
  }
  assert.equal(third.calls, 3)
  assert.equal(third.totalTokens, 205)
  const ledger = await readLedgerFile(env.ledgerPath)
  assert.equal(ledger.version, 1)
  assert.deepEqual(Object.keys(ledger.days), [localDayKey()])
  assert.equal(ledger.days[localDayKey()].deepseek['deepseek-chat'].calls, 2)
  assert.equal(ledger.cursor.s1.seq, 2)
  assert.equal(ledger.cursor.s2.seq, 1)
})

test('usage: a live event is counted once and stays counted after a replay', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    services: { sessionQuery: fakeSessionQuery({ live: { createdAt: now, events: [] } }) },
  })
  await env.module.init()
  const time = localNoon(new Date())
  env.emit({ id: 'live' }, routeEvent(0, 'deepseek', 'deepseek-reasoner', time))
  env.emit({ id: 'live' }, callEvent(1, time, { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 }))
  const afterLive = await env.module.methods['usage.overview']({})
  assert.equal(afterLive.today.totals.calls, 1)
  assert.equal(afterLive.today.totals.totalTokens, 17)

  // A replay must not re-count the live event (cursor = seq 1).
  const replayed = await env.module.methods['usage.overview']({ refresh: true })
  assert.equal(replayed.today.totals.calls, 1)
  assert.equal(replayed.today.totals.totalTokens, 17)
  assert.equal(replayed.trend.providers[0].provider, 'deepseek')
  assert.equal(replayed.trend.providers[0].models[0].model, 'deepseek-reasoner')
})

test('usage: an assistant/message without usage is not a call', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    services: {
      sessionQuery: fakeSessionQuery({
        s1: {
          createdAt: now,
          events: [
            routeEvent(0, 'deepseek', 'deepseek-chat', now),
            { type: 'assistant/message', seq: 1, time: now, data: { turn: 1, step: 1, message: {}, stream: [] } },
            { type: 'assistant/attempt', seq: 2, time: now, data: { turn: 1, step: 1, stream: [] } },
          ],
        },
      }),
    },
  })
  await env.module.init()
  const overview = await env.module.methods['usage.overview']({})
  assert.equal(overview.today.totals.calls, 0)
  assert.equal(overview.today.totals.totalTokens, 0)
  assert.equal(overview.day.hasData, false)
  assert.deepEqual(overview.availableDays, [])
})

test('usage: a fork-inherited prefix is not counted in the child session', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const time = localNoon(new Date())
  const parentEvents = mixedSessionEvents(time)
  const env = buildUsage({
    home,
    services: {
      sessionQuery: fakeSessionQuery({
        parent: { createdAt: now - 5_000, events: parentEvents },
        // The child log replays the parent prefix and adds one own call.
        child: {
          createdAt: now,
          events: [...parentEvents, callEvent(3, time, { inputTokens: 1, outputTokens: 1 })],
          inheritedEventCount: parentEvents.length,
        },
      }),
    },
  })
  await env.module.init()
  const overview = await env.module.methods['usage.overview']({})
  assert.equal(overview.today.totals.calls, 3)
  assert.equal(overview.today.totals.totalTokens, 195)
})

/* -------------------------------------------------------------------------- */
/* Date keys, retention, unknown routing                                      */
/* -------------------------------------------------------------------------- */

test('usage: invalid date keys are rejected on the way in and dropped on the way out', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ s1: { createdAt: now, events: mixedSessionEvents(localNoon(new Date())) } }),
    },
  })
  await env.module.init()
  await env.module.methods['usage.overview']({})
  // 2026-02-30 / 9999-99-99 are not real calendar days.
  await assert.rejects(() => env.module.methods['usage.overview']({ date: '2026-02-30' }), /非法日期/)
  await assert.rejects(() => env.module.methods['usage.overview']({ date: '9999-99-99' }), /非法日期/)
  await assert.rejects(() => env.module.methods['usage.overview']({ from: '2026-02-30', to: localDayKey() }), /非法日期/)
  await assert.rejects(() => env.module.methods['usage.overview']({ days: 3, date: 'yesterday' }), /非法日期/)

  // Seed the document with two impossible day keys plus one real day.
  const today = localDayKey()
  await writeFile(
    env.ledgerPath,
    `${JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      cursor: {},
      // History replay already succeeded, so the statistics start is the
      // retention window rather than the plugin start instant.
      meta: { historyReplay: true, since: null, replayAt: new Date().toISOString(), replayStatus: 'ready' },
      days: {
        '2026-02-30': { deepseek: { 'deepseek-chat': { inputTokens: 999, outputTokens: 0, calls: 9 } } },
        '9999-99-99': { ghost: { ghost: { inputTokens: 5, outputTokens: 0, calls: 1 } } },
        [today]: { deepseek: { 'deepseek-chat': { inputTokens: 1, outputTokens: 1, calls: 1 } } },
      },
    })}\n`,
  )
  const view = await env.module.methods['usage.overview']({})
  assert.deepEqual(view.availableDays, [today])
  assert.equal(view.today.totals.calls, 1)
  assert.equal(view.today.totals.totalTokens, 2)
  assert.equal(view.consistency.invalidDayKeyCount, 2)
  const diagnose = await env.module.methods['usage.diagnose']()
  const codes = diagnose.issues.map((issue) => issue.code)
  assert.ok(codes.includes('invalid-day-keys'), `expected invalid-day-keys in ${codes.join(',')}`)
})

test('usage: retention pruning removes day buckets older than usageRetentionDays', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    config: { usageRetentionDays: 7 },
    services: {
      sessionQuery: fakeSessionQuery({ s1: { createdAt: now, events: mixedSessionEvents(localNoon(new Date())) } }),
    },
  })
  await env.module.init()
  await env.module.methods['usage.overview']({})

  const today = localDayKey()
  const old = localDayKey(new Date(localNoon(new Date(), -30)))
  const fresh = localDayKey(new Date(localNoon(new Date(), -2)))
  const bucket = (calls) => ({ deepseek: { 'deepseek-chat': { inputTokens: 1, outputTokens: 1, calls } } })
  await writeFile(
    env.ledgerPath,
    `${JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      cursor: {},
      meta: { historyReplay: true, since: null, replayAt: new Date().toISOString(), replayStatus: 'ready' },
      days: { [old]: bucket(5), [fresh]: bucket(2), [today]: bucket(1) },
    })}\n`,
  )
  const view = await env.module.methods['usage.overview']({ days: 30 })
  assert.deepEqual(view.availableDays, [fresh, today])
  assert.equal(view.trend.daysWithData, 2)
  assert.equal(view.trend.totals.calls, 3)
  assert.equal(view.stats.retainedDays, 2)

  // The next write persists the pruned document.
  env.emit({ id: 's1' }, callEvent(9, localNoon(new Date()), { inputTokens: 1, outputTokens: 0 }))
  const summary = await env.module.methods['usage.summary']()
  assert.equal(summary.available, true)
  const ledger = await readLedgerFile(env.ledgerPath)
  assert.deepEqual(Object.keys(ledger.days).sort(), [fresh, today])
})

test('usage: an unresolvable route lands in the unknown bucket and is labelled', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const time = localNoon(new Date())
  const env = buildUsage({
    home,
    services: {
      sessionQuery: fakeSessionQuery({
        s1: { createdAt: now, events: [callEvent(0, time, { inputTokens: 4, outputTokens: 6 })] },
      }),
    },
  })
  await env.module.init()
  const overview = await env.module.methods['usage.overview']({})
  assert.equal(overview.today.totals.calls, 1)
  assert.equal(overview.trend.providers[0].provider, 'unknown')
  assert.equal(overview.trend.providers[0].unknown, true)
  assert.equal(overview.trend.providers[0].models[0].model, 'unknown')
  assert.equal(overview.trend.providers[0].models[0].unknown, true)
  assert.equal(overview.calibration.unknownBucket, 'unknown')
})

/* -------------------------------------------------------------------------- */
/* Time windows                                                               */
/* -------------------------------------------------------------------------- */

test('usage: today, the 30-day trend and a custom range are all local-day based', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const day = localNoon(new Date())
  const env = buildUsage({
    home,
    config: { usageReplayDays: 30, usageRetentionDays: 90 },
    services: {
      sessionQuery: fakeSessionQuery({
        today: { createdAt: now, events: [routeEvent(0, 'p1', 'm1', day), callEvent(1, day, { inputTokens: 10, outputTokens: 10 })] },
        yesterday: {
          createdAt: now - 3_600_000,
          events: [routeEvent(0, 'p2', 'm2', localNoon(new Date(), -1)), callEvent(1, localNoon(new Date(), -1), { inputTokens: 5, outputTokens: 5 })],
        },
      }),
    },
  })
  await env.module.init()
  const overview = await env.module.methods['usage.overview']({ days: 30 })
  assert.equal(overview.trend.days, 30)
  assert.equal(overview.trend.totals.calls, 2)
  assert.equal(overview.availableDays.length, 2)
  assert.equal(overview.trend.providers.length, 2)

  const yesterdayKey = localDayKey(new Date(localNoon(new Date(), -1)))
  const yesterday = await env.module.methods['usage.overview']({ date: yesterdayKey })
  assert.equal(yesterday.day.date, yesterdayKey)
  assert.equal(yesterday.day.totals.calls, 1)
  assert.equal(yesterday.today.totals.calls, 1)

  const custom = await env.module.methods['usage.overview']({ from: yesterdayKey, to: yesterdayKey })
  assert.equal(custom.trend.from, yesterdayKey)
  assert.equal(custom.trend.to, yesterdayKey)
  assert.equal(custom.trend.totals.calls, 1)

  // Ranges that are impossible or out of retention are rejected.
  await assert.rejects(() => env.module.methods['usage.overview']({ from: localDayKey(), to: '2000-01-01' }), /颠倒/)
  await assert.rejects(() => env.module.methods['usage.overview']({ from: localDayKey(new Date(localNoon(new Date(), -200))), to: localDayKey() }), /保留期/)
  await assert.rejects(() => env.module.methods['usage.overview']({ from: localDayKey() }), /同时提供/)
})

/* -------------------------------------------------------------------------- */
/* Degradation and switch                                                     */
/* -------------------------------------------------------------------------- */

test('usage: without history replay it reports a statistics start instead of zeros', async (t) => {
  const home = await makeTempHome(t)
  const env = buildUsage({ home, services: {} })
  await env.module.init()
  const time = localNoon(new Date())
  env.emit({ id: 'live' }, routeEvent(0, 'deepseek', 'deepseek-chat', time))
  env.emit({ id: 'live' }, callEvent(1, time, { inputTokens: 3, outputTokens: 4 }))

  const overview = await env.module.methods['usage.overview']({ days: 30 })
  assert.equal(overview.available, true)
  assert.equal(overview.source.historyReplay, false)
  assert.equal(overview.source.capable, false)
  assert.equal(typeof overview.source.since, 'string')
  assert.ok(!Number.isNaN(Date.parse(overview.source.since)), 'since must be a timestamp')
  assert.equal(overview.source.sinceDay, localDayKey())
  assert.equal(typeof overview.source.sinceReason, 'string')
  assert.ok(overview.source.sinceReason.length > 0)
  // The window is clamped to the statistics start: pre-enable days are absent,
  // never rendered as zero.
  assert.equal(overview.trend.from, overview.source.sinceDay)
  assert.deepEqual(overview.availableDays, [localDayKey()])
  assert.equal(overview.today.totals.calls, 1)

  const summary = await env.module.methods['usage.summary']()
  assert.equal(summary.historyReplay, false)
  assert.equal(summary.since, overview.source.since)

  const probe = env.module.probe()
  assert.equal(probe.state, 'PARTIAL')
  assert.ok(probe.detail.includes('sessionQuery') || probe.detail.length > 0)

  const diagnose = await env.module.methods['usage.diagnose']()
  assert.ok(diagnose.issues.some((issue) => issue.code === 'no-history-replay'))
})

test('usage: a dead sessionQuery is reported, not thrown', async (t) => {
  const home = await makeTempHome(t)
  const env = buildUsage({
    home,
    services: {
      sessionQuery: {
        listSessions: async () => {
          throw new Error('index offline')
        },
        readSession: async () => {
          throw new Error('index offline')
        },
      },
    },
  })
  await env.module.init()
  const overview = await env.module.methods['usage.overview']({})
  assert.equal(overview.available, true)
  assert.equal(overview.source.status === 'failed' || overview.source.status === 'unavailable', true)
  const diagnose = await env.module.methods['usage.diagnose']()
  assert.equal(diagnose.available, true)
  assert.ok(diagnose.issues.some((issue) => issue.code === 'replay-failed' || issue.code === 'no-history-replay'))
})

test('usage: turning statistics off stops capture and blocks recompute', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    services: { sessionQuery: fakeSessionQuery({ s1: { createdAt: now, events: mixedSessionEvents(localNoon(new Date())) } }) },
  })
  await env.module.init()
  await env.module.methods['usage.overview']({})
  const disabled = await env.module.methods['usage.setEnabled']({ enabled: false })
  assert.equal(disabled.enabled, false)

  const time = localNoon(new Date())
  env.emit({ id: 's1' }, callEvent(40, time, { inputTokens: 1000, outputTokens: 1000 }))
  const overview = await env.module.methods['usage.overview']({})
  assert.equal(overview.enabled, false)
  // Recorded data is kept; the disabled flag is what stops collection.
  assert.equal(overview.today.totals.calls, 2)
  await assert.rejects(() => env.module.methods['usage.recompute']({ mode: 'full' }), /已停用/)

  const enabled = await env.module.methods['usage.setEnabled']({ enabled: true })
  assert.equal(enabled.enabled, true)
  env.emit({ id: 's1' }, callEvent(41, time, { inputTokens: 1, outputTokens: 1 }))
  const resumed = await env.module.methods['usage.overview']({})
  assert.equal(resumed.enabled, true)
  assert.equal(resumed.today.totals.calls, 3)
})

/* -------------------------------------------------------------------------- */
/* Recompute                                                                  */
/* -------------------------------------------------------------------------- */

test('usage: recompute rebuilds the ledger from recorded sessions', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    services: { sessionQuery: fakeSessionQuery({ s1: { createdAt: now, events: mixedSessionEvents(localNoon(new Date())) } }) },
  })
  await env.module.init()
  await env.module.methods['usage.overview']({})

  // Pollute the document: a bogus provider bucket and a stale cursor.
  const ledger = await readLedgerFile(env.ledgerPath)
  ledger.days[localDayKey()].ghost = { ghost: { inputTokens: 500, outputTokens: 500, calls: 50 } }
  delete ledger.cursor.s1
  await writeFile(env.ledgerPath, `${JSON.stringify(ledger)}\n`)

  const result = await env.module.methods['usage.recompute']({ mode: 'full' })
  assert.equal(result.ok, true)
  assert.equal(result.sessions, 1)
  assert.equal(result.calls, 2)
  assert.equal(result.totalTokens, 193)
  const rebuilt = await readLedgerFile(env.ledgerPath)
  assert.equal(rebuilt.days[localDayKey()].ghost, undefined)
  assert.equal(rebuilt.cursor.s1.seq, 2)
  assert.equal(rebuilt.meta.recomputeMode, 'full')

  await assert.rejects(() => env.module.methods['usage.recompute']({ mode: 'nonsense' }), /未知重算模式/)
  // Recompute is idempotent as well.
  const again = await env.module.methods['usage.recompute']({ mode: 'window' })
  assert.equal(again.calls, 2)
  const audit = await readFile(env.core.storage.paths.audit, 'utf8')
  assert.ok(audit.includes('usage.recompute'), 'recompute must be audited')
})

/* -------------------------------------------------------------------------- */
/* Client source contract (static: the bundle is built by scripts/build-*)     */
/* -------------------------------------------------------------------------- */

test('usage: the client page keeps the required accessibility and switch hooks', async () => {
  const root = path.resolve(import.meta.dirname, '..')
  const page = await readFile(path.join(root, 'src/client/pages/usage.js'), 'utf8')
  assert.ok(page.includes('ACC.registerPage('), 'page must register itself')
  assert.ok(page.includes("id: 'usage'"), 'page id must be usage')
  assert.ok(page.includes('C.Disclosure'), 'collapsed sections must use the shared Disclosure component')
  assert.ok(page.includes('C.Card'), 'the headline must be one shared Card')
  assert.ok(page.includes("'usage.byModel'"), 'the model table loads on demand')
  assert.ok(page.includes("'usage.records'"), 'the records table loads on demand')
  // Toggle is a real switch for assistive tech.
  assert.ok(page.includes("role: 'switch'"), 'toggle needs role=switch')
  assert.ok(page.includes("'aria-checked'"), 'toggle needs aria-checked')
  // Chart bars need a text equivalent and keyboard focus.
  assert.ok(page.includes('title:'), 'chart bars need a title text equivalent')
  assert.ok(page.includes('tabIndex'), 'chart rows must be keyboard focusable')
  assert.ok(page.includes("role: 'img'") || page.includes("role: 'group'"), 'chart needs an accessible container role')
  // Polling must be gated by the enabled flag.
  assert.ok(page.includes('enabled'), 'page must react to the enabled flag')
  assert.ok(page.includes('setInterval'), 'auto refresh must exist')
  assert.ok(page.includes('clearInterval'), 'auto refresh must be cleaned up')
  // Host theme tokens only: no private palette, no --dsw-static-*, no dark branch.
  assert.ok(page.includes('--dsw-alias-state-business-primary'), 'bars must use the host business colour')
  assert.ok(page.includes('--dsw-alias-label-secondary'), 'secondary text must use the host token')
  assert.ok(page.includes('--dsw-alias-border-l2'), 'borders must use the host token')
  assert.ok(!page.includes('--dsw-static-'), 'raw palette tokens are forbidden')
  assert.ok(!page.includes('prefers-color-scheme'), 'no self-hosted dark branch')
  // The host content column scrolls; the page must not take over height/overflow.
  assert.ok(page.includes("padding: '8px 0'"), 'page root supplies its own padding only')
  assert.ok(!page.includes("overflow: 'auto'"), 'page root must not own scrolling')
  // The raw host reason and the old "unknown" badge are gone from the main copy.
  assert.ok(!page.includes("t('usage.unknownTag')"), 'no legacy unknown badge')
  assert.ok(!page.includes('sinceReason'), 'raw host reason must not be rendered directly')
  assert.ok(!page.includes('provider.detail'), 'raw provider failure text must not be rendered directly')
  // Errors keep their retry affordance.
  assert.ok(page.includes('onRetry:'), 'errors must expose a retry action')
  // No transport of its own: data goes through the kernel API helper only.
  assert.ok(!page.includes('require('), 'page must not require host packages')
  assert.ok(!page.includes('fetch('), 'page must not fetch directly')

  const i18n = await readFile(path.join(root, 'src/client/i18n/usage.js'), 'utf8')
  for (const key of [
    'nav.usage',
    'usage.summaryTitle',
    'usage.statCost',
    'usage.trendModelsTitle',
    'usage.recordsTitle',
    'usage.advancedTitle',
    'usage.quotaTitle',
    'usage.chipTitle',
    'usage.failed',
  ]) {
    assert.ok(i18n.includes(`'${key}'`), `missing i18n key ${key}`)
  }
  const built = await readFile(path.join(root, 'client.js'), 'utf8').catch(() => '')
  if (built.length > 0) assert.ok(built.includes('usage'), 'built client must include the usage page')
})

test('usage: every day key written by the module is a real local calendar day', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    services: {
      sessionQuery: fakeSessionQuery({
        s1: { createdAt: now, events: [routeEvent(0, 'p', 'm', localNoon(new Date(), -400)), callEvent(1, localNoon(new Date(), -400), { inputTokens: 1, outputTokens: 1 })] },
      }),
    },
  })
  await env.module.init()
  await env.module.methods['usage.overview']({})
  const ledger = await readLedgerFile(env.ledgerPath)
  for (const key of Object.keys(ledger.days)) assert.equal(isLocalDayKey(key), true, `invalid day key written: ${key}`)
  // 400 days ago is outside the retention window and must not be kept.
  assert.equal(Object.keys(ledger.days).includes(localDayKey(new Date(localNoon(new Date(), -400)))), false)
})

test('usage: a slow first pass answers pending with progress instead of blocking', async (t) => {
  // A cold replay over a large corpus takes seconds. The page must get an answer
  // inside the budget, know that the ledger is still being rebuilt, and see the
  // replay progress so it can show "12/437" instead of a spinner.
  const home = await makeTempHome(t)
  const now = Date.now()
  const query = fakeSessionQuery({
    s1: { createdAt: now - 60_000, events: mixedSessionEvents(localNoon(new Date())) },
  })
  const slowRead = query.readSession
  query.readSession = async (id) => {
    await new Promise((resolve) => setTimeout(resolve, 1_200))
    return slowRead(id)
  }
  const env = buildUsage({ home, services: { sessionQuery: query } })
  await env.module.init()
  const startedAt = Date.now()
  const first = await env.module.methods['usage.overview']({})
  const answeredMs = Date.now() - startedAt
  assert.equal(first.available, true)
  assert.equal(first.pending, true, 'a pass still running must be reported as pending')
  assert.ok(answeredMs < 1_100, `the read must not wait for the whole pass (${answeredMs} ms)`)
  assert.equal(first.replay.inFlight, true)
  assert.equal(first.replay.progress.total, 1)

  // Once the pass finishes the same call reports the real numbers and no pending.
  await new Promise((resolve) => setTimeout(resolve, 2_000))
  const second = await env.module.methods['usage.overview']({})
  assert.equal(second.pending, false)
  assert.equal(second.day.totals.calls, 2)
})

test('usage: an oversized log is skipped, counted and never read', async (t) => {
  // A 131 MiB session would cost hundreds of MB to buffer and stall the pass. The
  // replay must skip it, say so, and name it — never silently drop it.
  const home = await makeTempHome(t)
  const now = Date.now()
  const read = []
  const query = fakeSessionQuery({
    small: { createdAt: now - 60_000, events: mixedSessionEvents(localNoon(new Date())) },
    huge: { createdAt: now - 50_000, events: mixedSessionEvents(localNoon(new Date())) },
  })
  const originalRead = query.readSession
  query.readSession = async (id) => {
    read.push(id)
    return originalRead(id)
  }
  const env = buildUsage({
    home,
    services: {
      sessionQuery: query,
      sessionPersistence: {
        list: async () => [
          { header: { id: 'small' }, sizeBytes: 2 * 1024 * 1024, eventCount: 12, revision: 'r1' },
          { header: { id: 'huge' }, sizeBytes: 131 * 1024 * 1024, eventCount: 9000, revision: 'r2' },
        ],
      },
    },
  })
  await env.module.init()
  const overview = await env.module.methods['usage.overview']({})
  assert.equal(overview.pending, false)
  assert.equal(overview.partial.available, true)
  assert.equal(overview.partial.skippedLarge, 1)
  assert.equal(overview.partial.skippedBytes, 131 * 1024 * 1024)
  assert.equal(overview.partial.maxBytes, 128 * 1024 * 1024, 'the shipped default limit is reported')
  assert.match(overview.partial.reason, /131/)
  assert.deepEqual(read, ['small'], 'the oversized log was never read')
  assert.equal(overview.day.totals.calls, 2, 'the readable session is still counted')

  const summary = await env.module.methods['usage.summary']({})
  assert.equal(summary.partial.skippedLarge, 1)
})

test('usage: an unchanged log is skipped on the next pass, a changed one is read again', async (t) => {
  // `sessionPersistence.revision` is an opaque change token; equal revisions mean the
  // log did not change, so a restart re-reads only what moved. A second module on the
  // same storage models that restart.
  const home = await makeTempHome(t)
  const now = Date.now()
  const reads = []
  const revisions = { s1: 'rev:1', s2: 'rev:1' }
  const servicesFor = () => {
    const query = fakeSessionQuery({
      s1: { createdAt: now - 60_000, events: mixedSessionEvents(localNoon(new Date())) },
      s2: { createdAt: now - 50_000, events: mixedSessionEvents(localNoon(new Date())) },
    })
    const original = query.readSession
    query.readSession = async (id) => {
      reads.push(id)
      return original(id)
    }
    return {
      sessionQuery: query,
      sessionPersistence: {
        list: async () => [
          { header: { id: 's1' }, revision: revisions.s1, sizeBytes: 1024 },
          { header: { id: 's2' }, revision: revisions.s2, sizeBytes: 1024 },
        ],
      },
    }
  }

  const first = buildUsage({ home, services: servicesFor() })
  await first.module.init()
  const one = await first.module.methods['usage.overview']({})
  assert.equal(one.pending, false)
  assert.deepEqual(reads.sort(), ['s1', 's2'], 'the first pass reads every log')
  const firstCalls = one.day.totals.calls
  assert.ok(firstCalls > 0)

  // Second process, same storage, same revisions: no log is read at all.
  reads.length = 0
  const second = buildUsage({ home, services: servicesFor() })
  await second.module.init()
  const two = await second.module.methods['usage.overview']({})
  assert.equal(two.pending, false)
  assert.deepEqual(reads, [], 'unchanged logs are not re-read')
  assert.equal(two.day.totals.calls, firstCalls, 'the ledger still holds every call')
  assert.equal(two.source.skippedUnchanged, 2)

  // One log changed: only that one is read again, and its new call is folded.
  reads.length = 0
  revisions.s2 = 'rev:2'
  const thirdServices = servicesFor()
  const third = buildUsage({ home, services: thirdServices })
  await third.module.init()
  const three = await third.module.methods['usage.overview']({})
  assert.equal(three.pending, false)
  assert.deepEqual(reads, ['s2'], 'only the changed log is read')
  assert.equal(three.source.skippedUnchanged, 1)
  assert.equal(three.day.totals.calls, firstCalls)
})

test('usage: a pass larger than the read budget continues in the background until covered', async (t) => {
  // `usageReplaySessions` bounds one pass; a corpus above it would otherwise need
  // several restarts to be fully folded. The pass chains a follow-up so one start
  // finishes the job, and the follow-up only reads what the first pass left.
  const home = await makeTempHome(t)
  const now = Date.now()
  const reads = []
  const ids = ['a', 'b', 'c']
  const query = fakeSessionQuery(Object.fromEntries(ids.map((id, index) => [id, { createdAt: now - (60_000 - index * 1000), events: mixedSessionEvents(localNoon(new Date())) }])))
  const original = query.readSession
  query.readSession = async (id) => {
    reads.push(id)
    return original(id)
  }
  const env = buildUsage({
    home,
    config: { usageReplaySessions: 1 },
    services: {
      sessionQuery: query,
      sessionPersistence: { list: async () => ids.map((id) => ({ header: { id }, revision: `rev-${id}`, sizeBytes: 1024 })) },
    },
  })
  await env.module.init()
  const first = await env.module.methods['usage.overview']({})
  assert.equal(first.pending, false)
  assert.equal(reads.length, 1, 'the first pass reads one log')
  assert.equal(first.source.backlog, 2, 'the rest are reported as backlog')

  // The chained pass covers the remaining two without anyone clicking refresh.
  // Poll for the outcome instead of sleeping a fixed span: the follow-up is a
  // background pass, and a loaded machine can take longer than any constant.
  const deadline = Date.now() + 10_000
  let later = null
  while (Date.now() < deadline) {
    later = await env.module.methods['usage.overview']({})
    if (Array.isArray(later?.source?.backlog) ? later.source.backlog === 0 : Number(later?.source?.backlog ?? 0) === 0) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.ok(later !== null, 'the follow-up pass never reported')
  assert.equal(Number(later.source.backlog ?? 0), 0, `the backlog never drained: ${JSON.stringify(later.source)}`)
  assert.deepEqual([...reads].sort(), ['a', 'b', 'c'], 'the follow-up reads the remaining logs')
  assert.equal(later.source.backlog, 0)
  assert.equal(later.source.skippedUnchanged, 2, 'the folded logs are not read again')
  assert.equal(later.day.totals.calls, 6, 'all three sessions are in the ledger')
})

/* -------------------------------------------------------------------------- */
/* Provider / model rollups and cost                                           */
/* -------------------------------------------------------------------------- */

test('usage: provider and model rollups group the same ledger buckets', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  // Built-in family prices would price `deepseek-*` here; this case is about
  // grouping, so it keeps the cost column empty on purpose.
  const env = buildUsage({
    home,
    config: { usageBuiltinPrices: false },
    services: { sessionQuery: fakeSessionQuery({ s1: { createdAt: now, events: mixedSessionEvents(localNoon(new Date())) } }) },
  })
  await env.module.init()
  await env.module.methods['usage.overview']({})

  const today = localDayKey()
  const yesterday = localDayKey(new Date(localNoon(new Date(), -1)))
  const bucket = (input, output, calls) => ({
    deepseek: { 'deepseek-v4.1-flash': { inputTokens: input, outputTokens: output, cacheReadTokens: 100, calls } },
    openrouter: { 'deepseek-v4.1-flash': { inputTokens: 10, outputTokens: 5, calls: 1 } },
  })
  await writeFile(
    env.ledgerPath,
    `${JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      cursor: {},
      meta: { historyReplay: true, since: null, replayAt: new Date().toISOString(), replayStatus: 'ready' },
      days: { [yesterday]: bucket(100, 50, 2), [today]: bucket(200, 100, 3) },
    })}\n`,
  )

  const byProvider = await env.module.methods['usage.byProvider']({ days: 7 })
  assert.equal(byProvider.available, true)
  assert.equal(byProvider.grouped, 'provider')
  assert.equal(byProvider.pricesConfigured, 0)
  assert.equal(byProvider.providers.length, 2, 'two providers in the window')
  const deepseek = byProvider.providers.find((row) => row.provider === 'deepseek')
  assert.equal(deepseek.totals.calls, 5)
  assert.equal(deepseek.models[0].model, 'deepseek-v4.1-flash')
  assert.equal(deepseek.cost, null, 'no price list means no cost, not zero')
  assert.equal(byProvider.cost, null)

  const byModel = await env.module.methods['usage.byModel']({ days: 7 })
  assert.equal(byModel.grouped, 'model')
  assert.equal(byModel.models.length, 1, 'one model key spans both providers')
  const model = byModel.models[0]
  assert.equal(model.model, 'deepseek-v4.1-flash')
  assert.equal(model.providers.length, 2)
  const providerCalls = byProvider.providers.reduce((sum, row) => sum + row.totals.calls, 0)
  assert.equal(model.totals.calls, providerCalls, 'provider rollups and model rollups agree on calls')
  assert.equal(model.totals.calls, 7)
  assert.equal(model.cost, null)
  assert.equal(model.providers[0].provider, 'deepseek', 'providers are ordered by tokens')
})

test('usage: a configured price list adds cost and names what stays unpriced', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    config: {
      usagePrices: [
        { model: 'deepseek-v4.1-flash', input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
        { model: 'mystery-model', input: 1, output: 1 },
      ],
    },
    services: { sessionQuery: fakeSessionQuery({ s1: { createdAt: now, events: mixedSessionEvents(localNoon(new Date())) } }) },
  })
  await env.module.init()
  await env.module.methods['usage.overview']({})
  const today = localDayKey()
  await writeFile(
    env.ledgerPath,
    `${JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      cursor: {},
      meta: { historyReplay: true, since: null, replayAt: new Date().toISOString(), replayStatus: 'ready' },
      days: {
        [today]: {
          deepseek: {
            'deepseek-v4.1-flash': { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000, calls: 1 },
          },
          relay: { 'unpriced-model': { inputTokens: 500, outputTokens: 500, calls: 2 } },
        },
      },
    })}\n`,
  )
  const view = await env.module.methods['usage.byModel']({ days: 7 })
  const priced = view.models.find((row) => row.model === 'deepseek-v4.1-flash')
  // 1M uncached input at 1 + 1M output at 2 + 1M cache read at 0.1 = 3.1
  assert.equal(priced.cost, 3.1)
  assert.equal(priced.currency, 'USD')
  const unpriced = view.models.find((row) => row.model === 'unpriced-model')
  assert.equal(unpriced.cost, null)
  assert.deepEqual(view.unpriced, [{ provider: 'relay', model: 'unpriced-model' }], 'the gap is reported, not hidden')
  assert.equal(view.cost, 3.1, 'a single currency total is summed; the unpriced row is excluded')
  assert.deepEqual(view.currencies, ['USD'])
})

/* -------------------------------------------------------------------------- */
/* Prices, deltas, outlier flags, today                                       */
/* -------------------------------------------------------------------------- */

/** @param {Record<string, unknown>} days @param {string[]} extras */
function ledgerDoc(days) {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    cursor: {},
    meta: { historyReplay: true, since: null, replayAt: new Date().toISOString(), replayStatus: 'ready' },
    days,
  }
}

test('usage: the previous window drives deltas and the $/M outlier flag', async (t) => {
  const home = await makeTempHome(t)
  const today = localDayKey()
  const { shiftDay } = await import('../lib/core/usage-ledger.js')
  const yesterday = shiftDay(today, -1)
  const cell = (input, output, calls) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls })
  const env = buildUsage({ home, config: { usageBuiltinPrices: false, usagePrices: [
    { provider: 'a', model: 'cheap', input: 1, output: 2 },
    { provider: 'a', model: 'mid', input: 1, output: 2 },
    { provider: 'a', model: 'pricey', input: 30, output: 60 },
  ] }, services: {} })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [yesterday]: { a: { cheap: cell(100, 50, 2) } },
    [today]: { a: { cheap: cell(200, 100, 3), mid: cell(200, 100, 3), pricey: cell(200, 100, 3) } },
  }))}\n`)

  // One-day window: the previous window is exactly yesterday.
  const answer = await env.module.methods['usage.byModel']({ days: 1 })
  assert.equal(answer.previous.available, true)
  assert.equal(answer.previous.window.from, yesterday)
  assert.equal(answer.previous.window.to, yesterday)
  assert.equal(answer.previous.totals.totalTokens, 150)
  assert.equal(answer.totals.totalTokens, 900)
  assert.equal(answer.totalsDelta.totalTokens, 500, '150 -> 900 tokens')
  const cheap = answer.models.find((row) => row.model === 'cheap')
  assert.equal(cheap.delta.totalTokens, 100, '150 -> 300 tokens')
  assert.equal(cheap.outlier, false)
  assert.ok(cheap.perMillion > 0)
  const pricey = answer.models.find((row) => row.model === 'pricey')
  assert.equal(pricey.outlier, true, 'the expensive model is flagged against the median')
  assert.ok(pricey.multiple >= 3)
  assert.equal(answer.prices.source, 'config')
})
test('usage: folded facts carry their peak/off-peak window', async (t) => {
  const home = await makeTempHome(t)
  // 谷时折扣按价格声明，不按时间无条件打折：这里显式 opt-in，与内置 DeepSeek 价一致。
  const env = buildUsage({ home, config: { usagePrices: [{ provider: 'a', model: 'm', input: 1, output: 2, offPeakRatio: 0.5 }], usageBuiltinPrices: false }, services: {} })
  await env.module.init()
  const today = localDayKey()
  const usage = (i, o, c) => ({ inputTokens: i, outputTokens: o, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: c })
  const cell = (i, o, c) => ({ inputTokens: i, outputTokens: o, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: c })
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [today]: {
      a: {
        m: {
          ...cell(200, 100, 2),
          peak: cell(100, 50, 1),
          offPeak: cell(100, 50, 1),
        },
      },
    },
  }))}\n`)

  const answer = await env.module.methods['usage.byProvider']({ days: 1 })
  const row = answer.providers.find((entry) => entry.provider === 'a')
  assert.equal(row.costMethod, 'split')
  assert.equal(row.offPeakShare, 0.5)
  // Peak half (100@1 + 50@2)/1M = 0.0002; off-peak half at 50% = 0.0001; total 0.0003.
  assert.equal(row.cost, 0.0003)
  const flat = await env.module.methods['usage.byProvider']({ days: 1 })
  assert.equal(flat.providers[0].cost, row.cost)
})

test('usage: a price without an off-peak ratio is billed flat all day', async (t) => {
  // 谷时窗口是 DeepSeek 的计费表，不是通用夜间折扣。第三方模型在谷时段仍按原价。
  const home = await makeTempHome(t)
  const env = buildUsage({
    home,
    config: { usagePrices: [{ provider: 'third', model: 'x', input: 1, output: 2 }], usageBuiltinPrices: false },
    services: {},
  })
  await env.module.init()
  const today = localDayKey()
  const cell = (i, o, c) => ({ inputTokens: i, outputTokens: o, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: c })
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [today]: { third: { x: { ...cell(200, 100, 2), peak: cell(100, 50, 1), offPeak: cell(100, 50, 1) } } },
  }))}\n`)
  const row = (await env.module.methods['usage.byProvider']({ days: 1 })).providers.find((entry) => entry.provider === 'third')
  // 全部按峰时价：(200@1 + 100@2)/1M = 0.0004，不打折。
  assert.equal(row.cost, 0.0004)
  assert.equal(row.offPeakShare, 0.5, '窗口仍然被记录，只是不计折扣')
})

test('usage: built-in DeepSeek prices price known models and name the source', async (t) => {
  const home = await makeTempHome(t)
  const env = buildUsage({ home, services: {} })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [localDayKey()]: {
      deepseek: { 'deepseek-flash': { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
    },
  }))}\n`)

  const answer = await env.module.methods['usage.byProvider']({ days: 7 })
  assert.equal(answer.prices.source, 'builtin')
  assert.equal(answer.pricesConfigured, 0, 'the built-in list is not operator configuration')
  // 1M uncached input at $0.30 + 1M output at $1.20.
  assert.equal(answer.cost, 1.5)
  const row = answer.providers.find((entry) => entry.provider === 'deepseek')
  assert.equal(row.cost, 1.5)
})

test('usage: a local LiteLLM table fills prices and configuration wins over it', async (t) => {
  const home = await makeTempHome(t)
  const tablePath = path.join(home, 'model_prices_and_context_window.json')
  await writeFile(tablePath, JSON.stringify({ 'relay-model': { input_cost_per_token: 2e-6, output_cost_per_token: 5e-6 } }))
  const env = buildUsage({ home, config: { usagePriceTablePath: tablePath, usageBuiltinPrices: false }, services: {} })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [localDayKey()]: {
      relay: { 'relay-model': { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
    },
  }))}\n`)

  const answer = await env.module.methods['usage.byProvider']({ days: 7 })
  assert.equal(answer.prices.source, 'table')
  assert.equal(answer.cost, 7, '2 + 5 dollars per million')

  // Configuration for the same model must win; the table is only a fallback.
  const overridden = await env.module.methods['usage.byProvider']({ days: 7 })
  env.core.config.usagePrices = [{ provider: 'relay', model: 'relay-model', input: 1, output: 1 }]
  const after = await env.module.methods['usage.byProvider']({ days: 7 })
  assert.equal(after.prices.source, 'mixed', 'configuration plus the table')
  assert.equal(after.cost, 2)
  assert.equal(overridden.cost, 7)
})

test('usage: usage.today reports only today with cost and peak state', async (t) => {
  const home = await makeTempHome(t)
  const { shiftDay } = await import('../lib/core/usage-ledger.js')
  const today = localDayKey()
  const env = buildUsage({ home, services: {} })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [shiftDay(today, -1)]: { deepseek: { 'deepseek-flash': { inputTokens: 900_000, outputTokens: 900_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 9 } } },
    [today]: { deepseek: { 'deepseek-flash': { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 2 } } },
  }))}\n`)

  const answer = await env.module.methods['usage.today']({})
  assert.equal(answer.available, true)
  assert.equal(answer.date, today)
  assert.equal(answer.totals.calls, 2, 'yesterday is excluded')
  assert.equal(answer.totals.totalTokens, 2_000_000)
  assert.equal(answer.cost, 1.5)
  assert.equal(answer.currency, 'USD')
  assert.ok(['peak', 'off-peak'].includes(answer.peak.state))
  assert.equal(typeof answer.peak.nextChangeAt, 'string')
  assert.equal(answer.prices.source, 'builtin')
  // Same answer within the TTL: one ledger read, no recompute.
  const again = await env.module.methods['usage.today']({})
  assert.equal(again.cost, answer.cost)
})

test('usage: overview selected day carries the same cost figures as usage.today', async (t) => {
  const home = await makeTempHome(t)
  const today = localDayKey()
  const yesterday = localDayKey(new Date(Date.now() - 24 * 60 * 60 * 1000))
  const env = buildUsage({ home, services: {} })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [today]: {
      deepseek: { 'deepseek-flash': { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
      relay: { 'unpriced-model': { inputTokens: 500, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
    },
    [yesterday]: {
      deepseek: { 'deepseek-flash': { inputTokens: 2_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
    },
  }))}\n`)

  const overview = await env.module.methods['usage.overview']({})
  const todayView = await env.module.methods['usage.today']({})
  assert.equal(overview.day.cost, 1.5)
  assert.equal(overview.day.cost, todayView.cost, 'the page card and the sidebar chip must agree')
  assert.equal(overview.day.currency, 'USD')
  assert.equal(overview.day.currency, todayView.currency)
  assert.deepEqual(overview.day.currencies, ['USD'])
  assert.equal(overview.day.priced, true)
  assert.equal(overview.day.priced, todayView.priced)
  assert.equal(overview.day.unpricedCount, 1)
  assert.equal(overview.day.unpricedCount, todayView.unpricedCount)

  const earlier = await env.module.methods['usage.overview']({ date: yesterday })
  assert.equal(earlier.day.date, yesterday)
  assert.equal(earlier.day.hasData, true)
  assert.equal(earlier.day.cost, 1.8)
  assert.equal(earlier.day.currency, 'USD')
  assert.equal(earlier.day.unpricedCount, 0)
  assert.equal(overview.calibration.cost, 'estimated')

  // Without any price list the selected day reports no amount, never a fake zero.
  const home2 = await makeTempHome(t)
  const unpriced = buildUsage({ home: home2, config: { usageBuiltinPrices: false }, services: {} })
  await unpriced.module.init()
  await writeFile(unpriced.ledgerPath, `${JSON.stringify(ledgerDoc({
    [today]: { deepseek: { 'deepseek-flash': { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } } },
  }))}\n`)
  const noPrices = await unpriced.module.methods['usage.overview']({})
  assert.equal(noPrices.day.cost, null)
  assert.equal(noPrices.day.currency, null)
  assert.deepEqual(noPrices.day.currencies, [])
  assert.equal(noPrices.day.priced, false)
  assert.equal(noPrices.day.unpricedCount, 1)
  const noPriceToday = await unpriced.module.methods['usage.today']({})
  assert.equal(noPriceToday.cost, null)
  assert.equal(noPriceToday.currency, null)
  assert.equal(noPriceToday.priced, false)
  assert.equal(noPriceToday.unpricedCount, 1)
  assert.equal(noPriceToday.cost, noPrices.day.cost)
})

test('usage: a restart keeps attribution through the route the ledger remembers', async (t) => {
  // The live fold learns the route from events, but a turn already in flight when
  // the process restarts has no such event to learn from. The ledger's own
  // `routes` record is what keeps those facts off the unknown bucket.
  const home = await makeTempHome(t)
  const today = localDayKey()
  const cell = (input, output, calls) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls })
  const env = buildUsage({ home, services: { sessionQuery: fakeSessionQuery({}) } })
  await env.module.init()
  // Seed a ledger that already knows the route, then drop the in-memory map: that
  // is exactly the state a fresh process starts in.
  const doc = ledgerDoc({ [today]: { opendesgin: { 'deepseek-v4.1-flash-eco': cell(100, 10, 1) } } })
  doc.routes = { s1: { provider: 'opendesgin', model: 'deepseek-v4.1-flash-eco' } }
  await writeFile(env.ledgerPath, `${JSON.stringify(doc)}\n`)

  const time = localNoon(new Date())
  env.emit({ id: 's1' }, callEvent(7, time, { inputTokens: 50, outputTokens: 5, cacheReadTokens: 0 }))
  // A read flushes the pending batch; the write is what this test inspects.
  await env.module.methods['usage.overview']({})
  const written = JSON.parse(await readFile(env.ledgerPath, 'utf8'))
  const rows = written.days[today] ?? {}
  assert.equal(rows.unknown, undefined, `nothing may land in unknown after a restart: ${JSON.stringify(Object.keys(rows))}`)
  assert.equal(rows.opendesgin?.['deepseek-v4.1-flash-eco']?.calls, 2, 'both the seeded call and the live one')
})

test('usage: a forked session inherits the parent route instead of going unknown', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const time = localNoon(new Date())
  const parentEvents = mixedSessionEvents(time)
  const env = buildUsage({
    home,
    services: {
      sessionQuery: fakeSessionQuery({
        parent: { createdAt: now - 5_000, events: parentEvents },
        child: {
          createdAt: now,
          events: [...parentEvents, callEvent(3, time, { inputTokens: 1, outputTokens: 1 })],
          inheritedEventCount: parentEvents.length,
        },
      }),
    },
  })
  await env.module.init()
  await env.module.methods['usage.recompute']?.({ mode: 'full' })
  const written = JSON.parse(await readFile(env.ledgerPath, 'utf8'))
  const rows = written.days[localDayKey()] ?? {}
  assert.equal(rows.unknown, undefined, `a fork carries the parent route: ${JSON.stringify(Object.keys(rows))}`)
})

test('usage: a capped rebuild keeps days it had no session to cover', async (t) => {
  // usage.replaySessions caps how many sessions a rebuild reads. Rebuilding from
  // scratch would then delete every day those sessions never touched, which is a
  // silent history loss rather than a repair.
  const home = await makeTempHome(t)
  const now = Date.now()
  const time = localNoon(new Date())
  const today = localDayKey()
  // Inside testConfig's 30-day retention but outside the rebuilt sessions, so the
  // only reason it could disappear is the rebuild itself.
  const oldDate = new Date(); oldDate.setDate(oldDate.getDate() - 20)
  const old = oldDate.toLocaleDateString('sv-SE')
  const cell = (input, output, calls) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls })
  const env = buildUsage({
    home,
    config: { usageReplaySessions: 1 },
    // Two sessions with a one-session cap: the rebuild provably cannot see them all.
    services: {
      sessionQuery: fakeSessionQuery({
        a: { createdAt: now, events: mixedSessionEvents(time) },
        b: { createdAt: now - 1_000, events: mixedSessionEvents(time - 1_000) },
      }),
    },
  })
  await env.module.init()
  const seeded = ledgerDoc({ [old]: { deepseek: { 'deepseek-reasoner': cell(10_000, 1_000, 40) } } })
  await writeFile(env.ledgerPath, `${JSON.stringify(seeded)}\n`)

  const result = await env.module.methods['usage.recompute']({ mode: 'full' })
  assert.equal(result.ok, true)
  const written = JSON.parse(await readFile(env.ledgerPath, 'utf8'))
  assert.ok(written.days[today] !== undefined, 'the rebuilt day is present')
  assert.ok(written.days[old] !== undefined, 'a day no session covers is carried, not deleted')
  assert.equal(written.days[old].deepseek?.['deepseek-reasoner']?.calls, 40)
  assert.equal(result.carriedDays, 1)
})

test('usage: the page is reachable as its own settings section', async () => {
  // Usage carries a first-level entry of its own; the console keeps the page so
  // in-console links still resolve.
  const root = path.resolve(import.meta.dirname, '..')
  const app = await readFile(path.join(root, 'src/client/app.js'), 'utf8')
  assert.ok(app.includes("id: 'agent-control-usage'"), 'a second settings.section must be registered')
  assert.ok(app.includes("pageId: 'usage'"), 'that section renders the usage page')
  assert.ok(app.includes('function StandaloneSection'), 'the section shell must exist')
})

test('usage: the log limit is a deployment setting, not a constant', async (t) => {
  // A profile can raise it in cordis.yml, and the page can override that without a
  // config edit. Above the limit the log is skipped and reported; below it is read.
  const home = await makeTempHome(t)
  const now = Date.now()
  const morning = localNoon(new Date())
  const query = fakeSessionQuery({ huge: { createdAt: now, events: mixedSessionEvents(morning) } })
  const reads = []
  const originalRead = query.readSession
  query.readSession = async (id) => {
    reads.push(id)
    return originalRead(id)
  }
  query.listSessions = async () => [{ header: { id: 'huge', createdAt: now, sizeBytes: 40 * 1024 * 1024 } }]
  const env = buildUsage({
    home,
    config: { usageMaxLogBytes: 8 * 1024 * 1024 },
    services: {
      sessionQuery: query,
      sessionPersistence: {
        list: async () => [{ header: { id: 'huge' }, sizeBytes: 40 * 1024 * 1024, eventCount: 5000, revision: 'r1' }],
      },
    },
  })
  await env.module.init()

  const limits = await env.module.methods['usage.limits.get']({})
  assert.equal(limits.maxLogBytes, 8 * 1024 * 1024, 'the config value wins over the default')
  assert.equal(limits.source, 'config')

  const skipped = await env.module.methods['usage.overview']({})
  assert.equal(skipped.partial.skippedLarge, 1)
  assert.deepEqual(skipped.partial.ids, ['huge'], 'the skipped session is named')
  assert.equal(skipped.partial.maxBytes, 8 * 1024 * 1024)

  // Raising it from the page makes the same log readable without touching cordis.yml.
  const raised = await env.module.methods['usage.limits.set']({ maxLogBytes: 64 * 1024 * 1024 })
  assert.equal(raised.maxLogBytes, 64 * 1024 * 1024)
  assert.equal(raised.source, 'state')
  const afterRaise = await env.module.methods['usage.overview']({ refresh: true })
  assert.equal(afterRaise.partial.skippedLarge, 0, 'nothing is skipped once the limit covers the log')
  assert.ok(reads.includes('huge'), 'the log is read once it fits')

  // Clearing the override falls back to the profile config.
  const cleared = await env.module.methods['usage.limits.set']({ maxLogBytes: null })
  assert.equal(cleared.maxLogBytes, 8 * 1024 * 1024)
  assert.equal(cleared.source, 'config')
})

test('usage: an out-of-range limit is refused and writes nothing', async (t) => {
  const home = await makeTempHome(t)
  const env = buildUsage({ home })
  await env.module.init()
  for (const value of [0, 1024, -5, 8 * 1024 * 1024 * 1024, '4096']) {
    await assert.rejects(() => env.module.methods['usage.limits.set']({ maxLogBytes: value }), /上限/)
  }
  const limits = await env.module.methods['usage.limits.get']({})
  assert.equal(limits.source, 'default', 'a refusal writes nothing')
})

test('usage: a replay cannot regress the remembered route', async (t) => {
  // Replay re-reads the whole log. Writing every historical route would leave an
  // older provider/model behind, and the next turn (which carries no route event
  // of its own) would be attributed to it.
  const home = await makeTempHome(t)
  const { core } = buildUsage({ home, config: { usageBuiltinPrices: false }, services: {} })
  const ledger = core.storage
  const doc = await ledger.readLedger()
  const events = [
    { type: 'request/context', seq: 1, time: 1, data: { provider: 'old', model: 'm1' } },
    { type: 'assistant/message', seq: 2, time: 2, data: { usage: { inputTokens: 10, outputTokens: 5, calls: 1 } } },
    { type: 'request/context', seq: 3, time: 3, data: { provider: 'new', model: 'm2' } },
    { type: 'assistant/message', seq: 4, time: 4, data: { usage: { inputTokens: 10, outputTokens: 5, calls: 1 } } },
  ]
  const { foldSessionEvents } = await import('../lib/core/usage-ledger.js')
  foldSessionEvents(doc, { sessionId: 'route-replay', events, route: null, now: new Date() })
  assert.equal(doc.routes['route-replay'].provider, 'new')

  // The replay delivers the same (older) prefix first.
  foldSessionEvents(doc, { sessionId: 'route-replay', events: events.slice(0, 2), route: null, now: new Date() })
  assert.equal(doc.routes['route-replay'].provider, 'new', 'an older route must not overwrite the newest one')
})

test('usage: a route remembers the seq that guards it across a round-trip', async (t) => {
  // `routes` must survive sanitise, or a later replay would re-attribute the
  // session to its oldest provider/model.
  const home = await makeTempHome(t)
  const { sanitizeLedger } = await import('../lib/core/usage-ledger.js')
  const out = sanitizeLedger({
    version: 1,
    days: {},
    cursor: { s1: { seq: 7, updatedAt: new Date().toISOString() } },
    routes: { s1: { provider: 'p', model: 'm', seq: 9 } },
  }, {}).doc
  assert.equal(out.cursor.s1.seq, 7)
  assert.equal(out.routes.s1.seq, 9, 'the route keeps the seq that guards it')
  assert.equal(out.routes.s1.provider, 'p')
})

test('usage: a long log replays without double counting', async (t) => {
  // Every cold start re-reads the whole Session log. 250 usage facts (the size of
  // a real long conversation) must fold to the same totals on the second read; a
  // bounded per-seq set would be replayed and double the count.
  const home = await makeTempHome(t)
  const { foldSessionEvents, emptyLedgerDoc } = await import('../lib/core/usage-ledger.js')
  const doc = emptyLedgerDoc()
  // Use a fixed local noon so 250 simulated seconds can never straddle midnight.
  const noon = new Date()
  noon.setHours(12, 0, 0, 0)
  const t0 = noon.getTime()
  const facts = Array.from({ length: 250 }, (_, i) => ({
    type: 'assistant/message',
    seq: 4 + i * 2,
    time: t0 + i * 1000,
    data: { usage: { inputTokens: 10, outputTokens: 1, calls: 1 } },
  }))
  const cell = () => Object.values(Object.values(Object.values(doc.days)[0])[0])[0]
  foldSessionEvents(doc, { sessionId: 'long', events: facts, route: null, now: new Date() })
  assert.equal(cell().calls, 250)
  const replayed = foldSessionEvents(doc, { sessionId: 'long', events: facts, route: null, now: new Date() })
  assert.equal(replayed.counted, 0, 'a replay folds nothing twice')
  assert.equal(cell().calls, 250)

  // The same through a save/load cycle, which is what a restart actually does.
  const { sanitizeLedger } = await import('../lib/core/usage-ledger.js')
  const reloaded = sanitizeLedger(doc, {}).doc
  foldSessionEvents(reloaded, { sessionId: 'long', events: facts, route: null, now: new Date() })
  assert.equal(Object.values(Object.values(Object.values(reloaded.days)[0])[0])[0].calls, 250)
})

test('usage: one model billed in two currencies never reports a single total', async (t) => {
  // The same model can run on two providers with different currencies. Summing
  // their amounts would produce a number that exists in no currency.
  const home = await makeTempHome(t)
  const t1 = localDayKey()
  const cell = (input, output) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 })
  const env = buildUsage({
    home,
    config: {
      usageBuiltinPrices: false,
      usagePrices: [
        { provider: 'usd', model: 'shared', currency: 'USD', input: 1, output: 1 },
        { provider: 'eur', model: 'shared', currency: 'EUR', input: 2, output: 2 },
      ],
    },
    services: {},
  })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [t1]: { usd: { shared: cell(1_000_000, 0) }, eur: { shared: cell(1_000_000, 0) } },
  }))}\n`)
  const answer = await env.module.methods['usage.byModel']({ days: 1 })
  const row = answer.models.find((entry) => entry.model === 'shared')
  assert.equal(row.cost, null, 'no total across currencies')
  assert.equal(row.currency, null)
  assert.deepEqual([...row.currencies].sort(), ['EUR', 'USD'])
})

test('usage: an unconfigured holiday calendar is disclosed, not assumed', async (t) => {
  // The published rule excludes Chinese public holidays. Without a configured
  // calendar a weekday holiday bills at peak, and the panel has to say so rather
  // than present the discount as fully applied.
  const home = await makeTempHome(t)
  const plain = buildUsage({ home, config: { usageBuiltinPrices: false }, services: {} })
  await plain.module.init()
  const withoutCalendar = await plain.module.methods['usage.overview']({})
  assert.equal(withoutCalendar.peak.holidaysConfigured, false)

  const home2 = await makeTempHome(t)
  const configured = buildUsage({
    home: home2,
    config: { usageBuiltinPrices: false, usagePeakHolidays: ['2026-10-01'] },
    services: {},
  })
  await configured.module.init()
  const withCalendar = await configured.module.methods['usage.overview']({})
  assert.equal(withCalendar.peak.holidaysConfigured, true)
})

test('usage.records: one row per model call, newest first, bounded honestly', async (t) => {
  const home = await makeTempHome(t)
  const events = [
    { type: 'request/context', seq: 1, time: 1, data: { provider: 'deepseek', model: 'm' } },
    { type: 'assistant/message', seq: 2, time: Date.now() - 60_000, data: { usage: { inputTokens: 100, outputTokens: 10, calls: 1 } } },
    { type: 'assistant/message', seq: 3, time: Date.now() - 30_000, data: { usage: { inputTokens: 200, outputTokens: 20, cacheReadTokens: 50, calls: 1 } } },
  ]
  const env = buildUsage({
    home,
    config: { usageBuiltinPrices: false, usagePrices: [{ provider: 'deepseek', model: 'm', input: 1, output: 2 }] },
    services: { sessionQuery: fakeSessionQuery({ s1: { createdAt: Date.now(), title: 'demo', events } }) },
  })
  await env.module.init()
  const answer = await env.module.methods['usage.records']({ days: 1, limit: 10 })
  assert.equal(answer.available, true)
  assert.equal(answer.records.length, 2, 'one row per assistant/message with usage')
  assert.equal(answer.records[0].seq === undefined, true, 'rows carry time, not seq')
  assert.equal(answer.records[0].uncachedInputTokens, 200, 'newest first')
  assert.equal(answer.records[0].cacheReadTokens, 50)
  assert.equal(answer.records[1].uncachedInputTokens, 100)
  assert.equal(answer.records[0].provider, 'deepseek')
  assert.equal(answer.records[0].model, 'm')
  assert.equal(answer.calls, 2)
  assert.equal(answer.tokens, 380)
  assert.equal(answer.currency, 'USD')

  // The limit truncates the list but the total says what existed.
  const capped = await env.module.methods['usage.records']({ days: 1, limit: 1 })
  assert.equal(capped.records.length, 1)
  assert.equal(capped.total, 2)
  assert.equal(capped.truncated, true)
})

test('usage: the DeepSeek family rate applies to prefixed and suffixed spellings', async (t) => {
  // The published rate is per model family, not per route: a relay that reports
  // `deepseek/deepseek-v4.1-flash-1017`, an `-eco` alias and a `~deepseek/` prefix
  // are all the same model and bill at the same rate.
  const home = await makeTempHome(t)
  const t1 = localDayKey()
  const cell = (input, output) => ({ inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 })
  const env = buildUsage({ home, config: { usageBuiltinPrices: true }, services: {} })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [t1]: {
      faceb: { 'deepseek/deepseek-v4.1-flash-1017': cell(1_000_000, 100_000) },
      'workbuddy-global': { 'deepseek-v4.1-flash-eco': cell(1_000_000, 100_000) },
      local: { '~deepseek/deepseek-flash-latest': cell(1_000_000, 100_000) },
      other: { 'anthropic/claude-haiku-5.5': cell(1_000_000, 100_000) },
    },
  }))}\n`)
  const answer = await env.module.methods['usage.byProvider']({ days: 1 })
  const byProvider = (name) => answer.providers.find((row) => row.provider === name)
  // 1M input @0.3 + 0.1M output @1.2 = 0.42 for every DeepSeek spelling.
  for (const name of ['faceb', 'workbuddy-global', 'local']) {
    assert.equal(byProvider(name).cost, 0.42, `${name} must use the flash family rate`)
  }
  assert.equal(byProvider('other').cost, null, 'a non-DeepSeek model stays unpriced')
  assert.deepEqual(answer.unpriced.map((entry) => entry.provider), ['other'])
})

test('usage: the headline hit rate covers routes that report cache activity', async (t) => {
  // 99% route + a relay that reports no cache fields. Dividing across both
  // answers "what share of all input was a cache read" (83%) rather than "how
  // well does caching work" (99%), and the two sizes of the number mislead.
  const home = await makeTempHome(t)
  const { cacheEfficiency } = await import('../lib/core/usage-ledger.js')
  const rows = [
    { totals: { uncachedInputTokens: 1_000_000, cacheReadTokens: 99_000_000, cacheWriteTokens: 0 } },
    { totals: { uncachedInputTokens: 90_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 } },
  ]
  const cache = cacheEfficiency(rows)
  assert.equal(Math.round(cache.hitRate * 1000) / 10, 99, 'the caching routes keep their own rate')
  assert.equal(cache.excludedRoutes, 1)
  assert.equal(cache.excludedInput, 90_000_000, 'the excluded input is disclosed, not hidden')

  // And the page reports it: overview carries the scope next to the totals.
  const t1 = localDayKey()
  const cell = (input, read) => ({ inputTokens: input, outputTokens: 10, cacheReadTokens: read, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 })
  const env = buildUsage({ home, config: { usageBuiltinPrices: false }, services: {} })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [t1]: {
      deepseek: { 'deepseek-v4.1-flash': cell(1_000_000, 99_000_000) },
      relay: { 'deepseek-v4.1-flash': cell(90_000_000, 0) },
    },
  }))}\n`)
  const overview = await env.module.methods['usage.overview']({})
  assert.equal(Math.round(overview.day.cache.hitRate * 1000) / 10, 99)
  assert.equal(overview.day.cache.excludedRoutes, 1)
})

test('usage.records: off-peak rows use the off-peak price without throwing', async (t) => {
  const home = await makeTempHome(t)
  const shanghaiToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const now = Date.now()
  const events = [
    routeEvent(1, 'deepseek', 'deepseek-flash', now - 60_000),
    callEvent(2, now - 30_000, { inputTokens: 100, outputTokens: 10 }),
  ]
  const env = buildUsage({
    home,
    config: { usageBuiltinPrices: true, usagePeakHolidays: [shanghaiToday] },
    services: { sessionQuery: fakeSessionQuery({ s1: { createdAt: now, title: 'demo', events } }) },
  })
  await env.module.init()
  const answer = await env.module.methods['usage.records']({ days: 1, limit: 10 })
  assert.equal(answer.available, true)
  assert.equal(answer.records.length, 1)
  assert.equal(answer.records[0].window, 'offPeak')
  assert.equal(typeof answer.records[0].cost, 'number')
  assert.ok(answer.records[0].cost > 0, 'off-peak cost must be priced')
})

test('usage.records: a slow session log is skipped within the scan budget with an honest partial flag', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const events = [
    routeEvent(1, 'deepseek', 'deepseek-flash', now - 60_000),
    callEvent(2, now - 30_000, { inputTokens: 10, outputTokens: 2 }),
  ]
  const base = fakeSessionQuery({
    s1: { createdAt: now, title: 'fast', events },
    s2: { createdAt: now - 1, title: 'slow', events: [] },
  })
  const service = {
    listSessions: () => base.listSessions(),
    readSession: (id) => (id === 's2' ? new Promise(() => {}) : base.readSession(id)),
  }
  const env = buildUsage({ home, config: { usageBuiltinPrices: true }, services: { sessionQuery: service } })
  await env.module.init()
  const started = Date.now()
  const answer = await env.module.methods['usage.records']({ days: 1, limit: 10 })
  assert.equal(answer.available, true)
  assert.equal(answer.partial, true)
  assert.ok(answer.sessionsSkippedSlow >= 1)
  assert.ok(Date.now() - started < 3500, 'the records view must stay responsive')
  assert.equal(answer.records.length, 1, 'the fast session is scanned; the slow one is skipped, not invented')
})

test('usage.calendar: dense local days carry tokens and estimated cost', async (t) => {
  const home = await makeTempHome(t)
  const today = localDayKey()
  const { shiftDay } = await import('../lib/core/usage-ledger.js')
  const yesterday = shiftDay(today, -1)
  const env = buildUsage({ home, config: { usageBuiltinPrices: true }, services: {} })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [yesterday]: { deepseek: { 'deepseek-flash': { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } } },
    [today]: { deepseek: { 'deepseek-flash': { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 2 } } },
  }))}\n`)
  const answer = await env.module.methods['usage.calendar']({ days: 7 })
  assert.equal(answer.available, true)
  assert.equal(answer.today, today)
  assert.equal(answer.days.length, 7)
  assert.equal(answer.days[answer.days.length - 1].date, today)
  assert.equal(answer.days[answer.days.length - 2].date, yesterday)
  assert.equal(answer.daysWithData, 2)
  const todayRow = answer.days.find((day) => day.date === today)
  assert.equal(todayRow.hasData, true)
  assert.equal(todayRow.totals.totalTokens, 2_000_000)
  assert.equal(todayRow.totals.calls, 2)
  assert.equal(todayRow.cost, 1.5, '1M input at 0.30 + 1M output at 1.20')
  assert.equal(todayRow.currency, 'USD')
  assert.equal(todayRow.priced, true)
  assert.equal(answer.days[0].hasData, false, 'missing history days are explicit zero rows')
})

test('usage.prices: overrides persist, price unpriced models, and keep config precedence', async (t) => {
  const home = await makeTempHome(t)
  const today = localDayKey()
  const env = buildUsage({ home, config: { usageBuiltinPrices: true }, services: {} })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [today]: {
      relay: { mystery: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 2 } },
      deepseek: { 'deepseek-flash': { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
    },
  }))}\n`)

  const before = await env.module.methods['usage.prices']()
  assert.equal(before.available, true)
  assert.equal(before.source, 'builtin')
  assert.equal(before.counts.overrides, 0)
  assert.equal(before.entries.some((entry) => entry.model === 'deepseek-flash' && entry.origin === 'builtin'), true)
  assert.deepEqual(before.unpriced.map((row) => `${row.provider}|${row.model}`), ['relay|mystery'])
  assert.equal(before.unpriced[0].tokens, 2_000_000)

  const saved = await env.module.methods['usage.prices.set']({
    action: 'upsert',
    entry: { provider: 'relay', model: 'mystery', currency: 'USD', input: 10, output: 20 },
  })
  assert.equal(saved.overrides.length, 1)
  const after = await env.module.methods['usage.prices']()
  assert.equal(after.counts.overrides, 1)
  assert.equal(after.entries.find((entry) => entry.model === 'mystery').origin, 'overrides')
  assert.equal(after.source, 'mixed')
  assert.equal(after.unpriced.length, 0, 'the override prices the unpriced route')
  const priced = await env.module.methods['usage.byProvider']({ days: 7 })
  const row = priced.providers.find((entry) => entry.provider === 'relay')
  assert.equal(row.cost, 30, '1M input * 10 + 1M output * 20')

  // Operator configuration still wins over the plugin-owned override.
  env.core.config.usagePrices = [{ provider: 'relay', model: 'mystery', input: 1, output: 1 }]
  const configured = await env.module.methods['usage.byProvider']({ days: 7 })
  assert.equal(configured.providers.find((entry) => entry.provider === 'relay').cost, 2)

  await assert.rejects(
    env.module.methods['usage.prices.set']({ action: 'upsert', entry: { model: 'bad', input: -1, output: 2 } }),
    /input/,
  )
  const removed = await env.module.methods['usage.prices.set']({ action: 'delete', provider: 'relay', model: 'mystery' })
  assert.equal(removed.overrides.length, 0)
  assert.equal((await env.module.methods['usage.prices']()).counts.overrides, 0)
})

test('usage.prices.set: deleting a model-only override never deletes provider-scoped overrides of the same model', async (t) => {
  const home = await makeTempHome(t)
  const env = buildUsage({ home, services: {} })
  await env.module.init()
  await env.module.methods['usage.prices.set']({ action: 'upsert', entry: { model: 'm', input: 5, output: 6 } })
  await env.module.methods['usage.prices.set']({ action: 'upsert', entry: { provider: 'p1', model: 'm', input: 1, output: 2 } })
  // Also same model on p2 in CNY.
  await env.module.methods['usage.prices.set']({ action: 'upsert', entry: { provider: 'p2', model: 'm', currency: 'CNY', input: 7, output: 8 } })
  assert.equal((await env.module.methods['usage.prices']()).overrides.length, 3)

  // Omitting/null provider targets ONLY the model-only (unscoped) override (the UI sends provider:null).
  const afterGlobal = await env.module.methods['usage.prices.set']({ action: 'delete', model: 'm', currency: 'USD', provider: null })
  assert.deepEqual(afterGlobal.overrides.map((entry) => `${entry.provider ?? '*'}|${entry.model}`).sort(), ['p1|m', 'p2|m'])
  // Omitting currency deletes any currency for that exact provider+model.
  const afterP1 = await env.module.methods['usage.prices.set']({ action: 'delete', provider: 'p1', model: 'm' })
  assert.deepEqual(afterP1.overrides.map((entry) => `${entry.provider ?? '*'}|${entry.model}`), ['p2|m'])
})

test('usage.prices.set: concurrent upserts do not lose overrides (read-modify-write inside the lock)', async (t) => {
  const home = await makeTempHome(t)
  const env = buildUsage({ home, services: {} })
  await env.module.init()
  await Promise.all(Array.from({ length: 12 }, (_, index) =>
    env.module.methods['usage.prices.set']({ action: 'upsert', entry: { provider: 'relay', model: `m-${index}`, input: index + 1, output: 2 } }),
  ))
  const after = await env.module.methods['usage.prices']()
  assert.equal(after.overrides.length, 12)
  assert.equal(new Set(after.overrides.map((entry) => entry.model)).size, 12)
})

test('usage.prices.set: corrupt stored overrides refuse to write instead of silently wiping all overrides', async (t) => {
  const home = await makeTempHome(t)
  const env = buildUsage({ home, services: {} })
  await env.module.init()
  await env.core.storage.updateState((draft) => {
    draft.pricing = { overrides: [{ model: 'broken', input: -5, output: 2 }] }
    return draft
  })
  const view = await env.module.methods['usage.prices']()
  assert.equal(typeof view.overridesError, 'string')
  assert.ok(view.overridesError.length > 0)
  await assert.rejects(
    env.module.methods['usage.prices.set']({ action: 'upsert', entry: { model: 'new', input: 1, output: 1 } }),
    /覆盖/,
  )
  await assert.rejects(
    env.module.methods['usage.prices.set']({ action: 'delete', model: 'broken' }),
    /覆盖/,
  )
  const raw = JSON.parse(await readFile(env.core.storage.paths.state, 'utf8'))
  assert.equal(raw.pricing.overrides[0].input, -5, 'the original stored data must not be wiped')
})

test('usage.prices: provider+model override wins by normalized model spelling over the built-in family fallback', async (t) => {
  const home = await makeTempHome(t)
  const today = localDayKey()
  const env = buildUsage({
    home,
    config: {
      usageBuiltinPrices: true,
      usagePrices: [{ provider: 'other', model: 'deepseek-v4.1-flash', input: 50, output: 50 }],
    },
    services: {},
  })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [today]: {
      relay: { 'deepseek/deepseek-v4.1-flash': { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
      other: { 'deepseek-v4.1-flash': { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
    },
  }))}\n`)
  await env.module.methods['usage.prices.set']({ action: 'upsert', entry: { provider: 'relay', model: 'deepseek-v4.1-flash', input: 9, output: 9 } })
  const byProvider = await env.module.methods['usage.byProvider']({ days: 7 })
  const relay = byProvider.providers.find((row) => row.provider === 'relay')
  assert.equal(relay.cost, 9, 'override normalization (strip vendor prefix + case) beats built-in family price')
  const other = byProvider.providers.find((row) => row.provider === 'other')
  assert.equal(other.cost, 50, 'config usagePrices still wins over overrides')
})

test('usage.calendar: multi-currency days report costByCurrency and never a combined total', async (t) => {
  const home = await makeTempHome(t)
  const today = localDayKey()
  const env = buildUsage({
    home,
    config: {
      usageBuiltinPrices: false,
      usagePrices: [
        { provider: 'us', model: 'm-usd', currency: 'USD', input: 2, output: 4 },
        { provider: 'cn', model: 'm-cny', currency: 'CNY', input: 10, output: 20 },
      ],
    },
    services: {},
  })
  await env.module.init()
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({
    [today]: {
      us: { 'm-usd': { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
      cn: { 'm-cny': { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } },
    },
  }))}\n`)
  const calendar = await env.module.methods['usage.calendar']({ days: 7 })
  const row = calendar.days.find((day) => day.date === today)
  assert.equal(row.cost, null)
  assert.deepEqual(row.currencies, ['CNY', 'USD'])
  assert.deepEqual(row.costByCurrency, { CNY: 10, USD: 2 })
})

test('usage.prices: unpriced list reports the true total and fallback cacheWrite matches billing', async (t) => {
  const home = await makeTempHome(t)
  const today = localDayKey()
  const env = buildUsage({ home, config: { usageBuiltinPrices: true }, services: {} })
  await env.module.init()
  const models = {}
  for (let i = 0; i < 35; i += 1) {
    models[`unpriced-${i}`] = { inputTokens: 1000 * (i + 1), outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 }
  }
  await writeFile(env.ledgerPath, `${JSON.stringify(ledgerDoc({ [today]: { relay: models } }))}\n`)
  const view = await env.module.methods['usage.prices']()
  assert.equal(view.unpriced.length, 30)
  assert.equal(view.totalUnpriced, 35)
  const flash = view.entries.find((entry) => entry.model === 'deepseek-flash')
  assert.equal(flash.cacheWrite, flash.input, 'billing falls back cacheWrite to input, so the table must show it')
})

test('usage: flushNow waits for a flush already queued on flushChain (no read-before-write race)', async (t) => {
  const home = await makeTempHome(t)
  const now = Date.now()
  const env = buildUsage({
    home,
    services: { sessionQuery: fakeSessionQuery({ s1: { createdAt: now, events: [] } }) },
  })
  await env.module.init()
  // Wrap updateLedger to delay the queued write so we deterministically hit the
  // window where flushChain is mid-write when usage.overview calls flushNow.
  const origUpdateLedger = env.core.storage.updateLedger
  let delayWrites = false
  env.core.storage.updateLedger = async (mutate) => {
    if (delayWrites) await new Promise((r) => setTimeout(r, 80))
    return origUpdateLedger(mutate)
  }
  const time = Date.now()
  env.emit({ id: 's1' }, routeEvent(1, 'deepseek', 'deepseek-flash', time))
  delayWrites = true
  env.emit({ id: 's1' }, callEvent(2, time + 1000, { inputTokens: 42, outputTokens: 7 }))
  // Wait past the 250ms debounce timer so scheduleFlush enqueues flushPending on flushChain,
  // then immediately read via usage.overview while that write is still sleeping in our delay.
  await new Promise((r) => setTimeout(r, 270))
  const overview = await env.module.methods['usage.overview']({})
  const day = localDayKey(new Date(time + 1000))
  assert.ok((overview.day.totals.totalTokens ?? 0) >= 49 || (overview.day.hasData === true), `overview must already include the flushed batch, got ${JSON.stringify(overview.day.totals)} for ${day}`)
})


test('usage.limits.set writes configOverrides.usageMaxLogBytes (same store as prefs.set)', async (t) => {
  const { home, module } = await (async () => {
    const { createCore, normalizeConfig } = await import('../lib/core/index.js')
    const createUsage = (await import('../lib/modules/d-usage.js')).default
    const createPrefs = (await import('../lib/modules/q-prefs.js')).default
    const { fakeCtx, makeTempHome } = await import('./helpers.mjs')
    const home = await makeTempHome(t)
    const raw = testConfig({ storageDir: path.join(home, 'acc') })
    const core = createCore({ ctx: fakeCtx({ services: {} }), config: normalizeConfig(raw), rawInput: raw, log: { info() {}, warn() {}, error() {} } })
    const usage = createUsage(core)
    const prefs = createPrefs(core)
    await usage.init()
    await prefs.init()
    return { home, module: { usage, prefs } }
  })()
  void home
  const setRes = await module.usage.methods['usage.limits.set']({ maxLogBytes: 96 * 1024 * 1024 })
  assert.equal(setRes.maxLogBytes, 96 * 1024 * 1024)
  assert.equal(setRes.source, 'state')
  const prefsView = await module.prefs.methods['prefs.get']({})
  assert.equal(prefsView.fields.usageMaxLogBytes.value, 96 * 1024 * 1024)
  assert.equal(prefsView.fields.usageMaxLogBytes.source, 'state')

  // prefs.set reset is reflected immediately by usage.limits.get.
  await module.prefs.methods['prefs.set']({ reset: ['usageMaxLogBytes'] })
  const afterReset = await module.usage.methods['usage.limits.get']({})
  assert.notEqual(afterReset.maxLogBytes, 96 * 1024 * 1024)
})

test('usage.today: reports real enabled flag and invalidates cache on usage.setEnabled', async (t) => {
  const home = await makeTempHome(t)
  const env = buildUsage({ home, services: { sessionQuery: fakeSessionQuery({}) } })
  await env.module.init()
  const before = await env.module.methods['usage.today']({})
  assert.equal(before.enabled, true)
  await env.module.methods['usage.setEnabled']({ enabled: false })
  const afterOff = await env.module.methods['usage.today']({})
  assert.equal(afterOff.enabled, false)
  await env.module.methods['usage.setEnabled']({ enabled: true })
  const afterOn = await env.module.methods['usage.today']({})
  assert.equal(afterOn.enabled, true)
})

test('peak-window: duplicate weekday numbers in custom windows are deduplicated', async () => {
  const { normalisePeakWindows } = await import('../lib/core/peak-window.js')
  const out = normalisePeakWindows([{ days: [1, 1, 2], fromMinutes: 60, toMinutes: 120 }])
  assert.deepEqual(out[0].days, [1, 2])
})
