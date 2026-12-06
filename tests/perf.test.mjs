/**
 * Performance contract for the three hot read paths — `tools.list`,
 * `diagnostics.run` and `recovery.scan`: a short-TTL cache, same-key in-flight
 * coalescing, parameter-complete keys, explicit `refresh`, errors never cached,
 * LRU bounds, TTL expiry, bounded start-up warm-up, and the diagnostics cache
 * counters. Every session is synthetic; no test reads a real session log or the
 * real `$DSH_HOME`.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { createCache, resolveCacheTtlMs, withCacheMeta } from '../lib/core/cache.js'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createDiagnosticsModule from '../lib/modules/f-diagnostics.js'
import createToolsModule from '../lib/modules/b-tools.js'
import createRecoveryModule from '../lib/modules/i-recovery.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const NOW = Date.now()
const DAY = 24 * 60 * 60 * 1000
const SESSION_COUNT = 24

/** @param {number} ms @returns {Promise<void>} */
function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * Poll until `predicate` holds; fails the test after the budget instead of
 * hanging when a fire-and-forget warm-up never finishes.
 * @param {() => boolean} predicate
 * @param {string} label
 */
async function waitFor(predicate, label) {
  const deadline = Date.now() + 2000
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
  assert.fail(`timed out waiting for ${label}`)
}

/**
 * Build a core around fake services. `cacheTtlMs` is merged into the normalized
 * config exactly as an operator override would be.
 * @param {string} home
 * @param {Record<string, unknown>} services
 * @param {{ cacheTtlMs?: number, siblings?: Record<string, Function> }} [options]
 */
function buildCore(home, services, options = {}) {
  const ctx = fakeCtx({ services })
  // The override goes through `normalizeConfig`, exactly like a cordis row
  // value, so the test proves the real configuration path is wired.
  const config = normalizeConfig(testConfig({
    storageDir: path.join(home, 'acc'),
    ...(options.cacheTtlMs === undefined ? {} : { cacheTtlMs: options.cacheTtlMs }),
  }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.1.0-perf'
  core.registry = {
    list: () => [],
    dispatch: async (method) => {
      const handler = options.siblings?.[method]
      if (handler === undefined) {
        const error = new Error(`未知方法：${method}`)
        error.code = 'not_found'
        throw error
      }
      return handler()
    },
  }
  return core
}

/* -------------------------------------------------------------------------- */
/* Synthetic host data                                                        */
/* -------------------------------------------------------------------------- */

/** @param {string} name */
function toolDefinition(name) {
  return {
    name,
    description: `Tool ${name} description`,
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => { throw new Error('the inventory must never execute a tool') },
  }
}

/**
 * A tools service that counts registry reads, so "one factory run" is provable
 * without timing.
 * @param {string[]} names
 */
function countingToolsService(names) {
  const counters = { definitions: 0, executable: 0, schemas: 0 }
  const definitions = names.map((name) => toolDefinition(name))
  return {
    counters,
    service: {
      definitions: (scope) => {
        counters.definitions += 1
        return scope === undefined || scope === null ? definitions : definitions
      },
      executable: () => { counters.executable += 1; return undefined },
      schemas: () => { counters.schemas += 1; return names.map((name) => ({ name })) },
    },
  }
}

/** Three `tool/call` + `tool/result` pairs inside the default window. */
function toolEvents(base) {
  const events = []
  for (let index = 0; index < 3; index += 1) {
    const callId = `call-${base}-${index}`
    events.push({ type: 'tool/call', seq: events.length + 1, time: base + index * 10, data: { callId, name: 'read' } })
    events.push({
      type: 'tool/result',
      seq: events.length + 1,
      time: base + index * 10 + 4,
      data: {
        message: { toolCallId: callId, isError: index === 2 },
        ...(index === 2 ? { error: { code: 'E_PERF' } } : {}),
      },
    })
  }
  return events
}

/** A session whose final turn is open, so recovery does real analysis work. */
function interruptedEvents(base) {
  return [
    { type: 'turn/start', seq: 1, time: base, data: { turn: 1 } },
    { type: 'step/start', seq: 2, time: base + 1, data: { turn: 1, step: 1 } },
    { type: 'tool/call', seq: 3, time: base + 2, data: { callId: `open-${base}`, name: 'bash' } },
  ]
}

/**
 * Synthetic sessions with a stable id, a tool-call history and (for every third
 * session) an interrupted final turn. `readSession` sleeps 1 ms so a cache miss
 * is measurably slower than a hit.
 */
function countingSessionQuery(options = {}) {
  const counters = { listSessions: 0, readSession: 0 }
  const sessions = []
  for (let index = 0; index < (options.count ?? SESSION_COUNT); index += 1) {
    const sessionId = `synthetic-${index}`
    const base = NOW - (index + 1) * 60_000
    sessions.push({
      record: {
        header: { id: sessionId, cwd: '/tmp/project', createdAt: base },
        live: false,
        persisted: true,
      },
      events: index % 3 === 0 ? interruptedEvents(base) : toolEvents(base),
    })
  }
  const byId = new Map(sessions.map((session) => [session.record.header.id, session]))
  return {
    counters,
    service: {
      async listSessions() {
        counters.listSessions += 1
        if (options.listThrows === true) throw new Error('session listing exploded')
        return sessions.map((session) => session.record)
      },
      async readSession(sessionId) {
        counters.readSession += 1
        await delay(1)
        const session = byId.get(String(sessionId))
        if (session === undefined) throw new Error(`unknown session ${String(sessionId)}`)
        return { session: session.record.header, events: session.events }
      },
    },
  }
}

/* -------------------------------------------------------------------------- */
/* lib/core/cache.js unit contract                                            */
/* -------------------------------------------------------------------------- */

test('cache: a second resolve hits, one factory run, and age is reported', async () => {
  let clock = 1_000
  const cache = createCache({ ttlMs: 500, maxEntries: 4, now: () => clock })
  let runs = 0
  const factory = async () => {
    runs += 1
    return { hit: runs }
  }

  const first = await cache.resolve('k', factory)
  assert.equal(first.cached, false)
  assert.equal(first.ageMs, 0)
  assert.equal(runs, 1)

  clock += 120
  const second = await cache.resolve('k', factory)
  assert.equal(second.cached, true)
  assert.equal(second.value.hit, 1)
  assert.equal(second.ageMs, 120)
  assert.equal(runs, 1)

  const stats = cache.stats()
  assert.equal(stats.entries, 1)
  assert.equal(stats.hits, 1)
  assert.equal(stats.misses, 1)
  assert.equal(stats.inflight, 0)
  assert.equal(stats.factoryRuns, 1)
})

test('cache: five concurrent resolves of one key share a single factory run', async () => {
  const cache = createCache({ ttlMs: 1_000, maxEntries: 4 })
  let runs = 0
  /** @type {() => void} */
  let release
  const gate = new Promise((resolve) => { release = () => resolve(undefined) })
  const factory = async () => {
    runs += 1
    await gate
    return { ok: true }
  }

  const calls = Array.from({ length: 5 }, () => cache.resolve('shared', factory))
  release()
  const results = await Promise.all(calls)
  assert.equal(runs, 1, 'the same key must run one factory')
  assert.ok(results.every((result) => result.value.ok === true))
  assert.ok(results.every((result) => result.cached === false))
  const stats = cache.stats()
  assert.equal(stats.inflight, 0)
  assert.equal(stats.coalesced, 4)
  assert.equal(stats.factoryRuns, 1)

  // A later resolve is a normal hit, not a coalesced one.
  const after = await cache.resolve('shared', factory)
  assert.equal(after.cached, true)
  assert.equal(runs, 1)
})

test('cache: a rejected factory is never stored and the next caller retries', async () => {
  const cache = createCache({ ttlMs: 10_000 })
  let runs = 0
  const failing = async () => {
    runs += 1
    throw Object.assign(new Error('upstream exploded'), { code: 'E_UPSTREAM' })
  }

  await assert.rejects(() => cache.resolve('k', failing), (error) => error.code === 'E_UPSTREAM')
  await assert.rejects(() => cache.resolve('k', failing), (error) => error.code === 'E_UPSTREAM')
  assert.equal(runs, 2, 'a failed read must not be cached')
  assert.equal(cache.get('k'), undefined)

  const recovered = await cache.resolve('k', async () => {
    runs += 1
    return { ok: true }
  })
  assert.equal(recovered.cached, false)
  assert.equal(recovered.value.ok, true)
  assert.equal(runs, 3)
  assert.equal(cache.stats().errors, 2)
})

test('cache: ttl expiry recomputes and LRU bounds the entry count', async () => {
  let clock = 5_000
  const cache = createCache({ ttlMs: 100, maxEntries: 2, now: () => clock })
  let runs = 0
  const factory = async () => {
    runs += 1
    return { run: runs }
  }

  await cache.resolve('a', factory)
  await cache.resolve('b', factory)
  // Touching `a` makes `b` the least-recently-used entry.
  assert.equal(cache.get('a').run, 1)
  await cache.resolve('c', factory)
  assert.equal(cache.get('b'), undefined, 'the LRU entry must be evicted')
  assert.equal(cache.get('a').run, 1)
  assert.equal(cache.stats().entries, 2)
  assert.equal(cache.stats().evictions, 1)

  clock += 150
  const expired = await cache.resolve('a', factory)
  assert.equal(expired.cached, false)
  assert.equal(runs, 4, 'the factory runs again after the TTL')

  cache.delete('a')
  assert.equal(cache.get('a'), undefined)
  cache.clear()
  assert.equal(cache.stats().entries, 0)
})

test('cache: delete/clear invalidate an in-flight computation instead of resurrecting it', async () => {
  const cache = createCache({ ttlMs: 10_000 })
  const gate = new Promise((resolve) => { setTimeout(resolve, 15) })
  const pending = cache.resolve('k', async () => {
    await gate
    return { stale: true }
  })
  cache.delete('k')
  await pending
  assert.equal(cache.get('k'), undefined, 'a computation started before the delete must not store')

  const pendingClear = cache.resolve('k', async () => {
    await gate
    return { stale: true }
  })
  cache.clear()
  await pendingClear
  assert.equal(cache.get('k'), undefined, 'a computation started before clear() must not store')
})

test('cache: shouldCache=false keeps a degraded result out of the cache', async () => {
  const cache = createCache({ ttlMs: 10_000 })
  let runs = 0
  const factory = async () => {
    runs += 1
    return { available: false, reason: 'host service missing' }
  }
  await cache.resolve('k', factory, { shouldCache: (value) => value.available === true })
  await cache.resolve('k', factory, { shouldCache: (value) => value.available === true })
  assert.equal(runs, 2, 'a degraded result must be retried, not pinned')
})

test('cache: ttl 0 disables storing, and withCacheMeta never mutates the stored value', async () => {
  const disabled = createCache({ ttlMs: 0 })
  let runs = 0
  await disabled.resolve('k', async () => { runs += 1; return { n: runs } })
  await disabled.resolve('k', async () => { runs += 1; return { n: runs } })
  assert.equal(runs, 2)
  assert.equal(disabled.stats().entries, 0)

  const value = { available: true, items: [1] }
  const decorated = withCacheMeta({ value, cached: true, ageMs: 42 })
  assert.deepEqual(value, { available: true, items: [1] })
  assert.equal(decorated.cached, true)
  assert.equal(decorated.cacheAgeMs, 42)
})

test('cache: config resolution accepts a number, a per-module object, 0 and clamps', () => {
  assert.equal(resolveCacheTtlMs({ cacheTtlMs: 1234 }, 'tools', 30_000), 1234)
  assert.equal(resolveCacheTtlMs({ cacheTtlMs: { tools: 500, recovery: 900 } }, 'tools', 30_000), 500)
  assert.equal(resolveCacheTtlMs({ cacheTtlMs: { tools: 500 } }, 'recovery', 60_000), 60_000)
  assert.equal(resolveCacheTtlMs({ cacheTtlMs: 0 }, 'diagnostics', 30_000), 0)
  assert.equal(resolveCacheTtlMs({}, 'tools', 30_000), 30_000)
  assert.equal(resolveCacheTtlMs({ cacheTtlMs: 'soon' }, 'tools', 30_000), 30_000)
  assert.equal(resolveCacheTtlMs({ cacheTtlMs: 9_999_999 }, 'tools', 30_000), 3_600_000)
})

test('config: the cordis cacheTtlMs value tunes every cached module', async (t) => {
  const home = await makeTempHome(t)
  /** @param {unknown} cacheTtlMs */
  function modulesFor(cacheTtlMs) {
    const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc'), cacheTtlMs }))
    const core = createCore({ ctx: fakeCtx({ services: {} }), config, log: { info() {}, warn() {}, error() {} } })
    return {
      tools: createToolsModule(core),
      diagnostics: createDiagnosticsModule(core),
      recovery: createRecoveryModule(core),
    }
  }

  // Object form: one module at a time, including the diagnostics summary key.
  const tuned = modulesFor({ tools: 25, diagnostics: 40, diagnosticsSummary: 55, recovery: 70 })
  assert.equal(tuned.tools.caches.inventory.stats().ttlMs, 25)
  assert.equal(tuned.diagnostics.caches.report.stats().ttlMs, 40)
  assert.equal(tuned.diagnostics.caches.summary.stats().ttlMs, 55)
  assert.equal(tuned.recovery.caches.scan.stats().ttlMs, 70)
  assert.equal(tuned.recovery.caches.summary.stats().ttlMs, 70)

  // Number form applies to every cached module.
  const uniform = modulesFor(90)
  assert.equal(uniform.tools.caches.inventory.stats().ttlMs, 90)
  assert.equal(uniform.diagnostics.caches.report.stats().ttlMs, 90)
  assert.equal(uniform.diagnostics.caches.summary.stats().ttlMs, 90)
  assert.equal(uniform.recovery.caches.scan.stats().ttlMs, 90)
  assert.equal(uniform.recovery.caches.summary.stats().ttlMs, 90)

  // 0 turns caching off everywhere.
  const disabled = modulesFor(0)
  for (const stats of [
    disabled.tools.caches.inventory.stats(),
    disabled.diagnostics.caches.report.stats(),
    disabled.diagnostics.caches.summary.stats(),
    disabled.recovery.caches.scan.stats(),
    disabled.recovery.caches.summary.stats(),
  ]) assert.equal(stats.ttlMs, 0)

  // `null` keeps the module defaults, which the modules expose for operators.
  const defaults = modulesFor(null)
  assert.equal(defaults.tools.cacheDefaults.cacheTtlMs, 30_000)
  assert.equal(defaults.diagnostics.cacheDefaults.cacheTtlMs, 30_000)
  assert.equal(defaults.diagnostics.cacheDefaults.cacheSummaryTtlMs, 300_000)
  assert.equal(defaults.recovery.cacheDefaults.cacheTtlMs, 30_000)
  assert.equal(defaults.recovery.cacheDefaults.cacheSummaryTtlMs, 60_000)
})

/* -------------------------------------------------------------------------- */
/* tools.list                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * @param {import('node:test').TestContext} t
 * @param {{ cacheTtlMs?: number, names?: string[] }} [options]
 */
async function toolsHarness(t, options = {}) {
  const home = await makeTempHome(t)
  const tools = countingToolsService(options.names ?? ['read', 'write', 'edit'])
  const sessionQuery = countingSessionQuery()
  const core = buildCore(home, {
    tools: tools.service,
    agents: { list: async () => [{ id: 'agent-a', status: 'idle' }, { id: 'agent-b', status: 'idle' }] },
    sessionQuery: sessionQuery.service,
  }, { cacheTtlMs: options.cacheTtlMs })
  return { module: createToolsModule(core), counters: tools.counters, sessions: sessionQuery.counters, core }
}

test('tools.list: the second identical call is a cache hit with one registry scan', async (t) => {
  const { module, counters, sessions } = await toolsHarness(t)
  const started = performance.now()
  const first = await module.methods['tools.list']({ days: 7 })
  const firstMs = performance.now() - started
  const definitionsAfterFirst = counters.definitions
  const readsAfterFirst = sessions.readSession
  assert.equal(first.cached, false)
  assert.ok(definitionsAfterFirst > 0)
  assert.ok(readsAfterFirst > 0)

  const hitStarted = performance.now()
  const second = await module.methods['tools.list']({ days: 7 })
  const hitMs = performance.now() - hitStarted
  assert.equal(second.cached, true)
  assert.ok(second.cacheAgeMs >= 0)
  assert.equal(counters.definitions, definitionsAfterFirst, 'a hit must not re-read the registry')
  assert.equal(sessions.readSession, readsAfterFirst, 'a hit must not re-scan sessions')
  assert.ok(hitMs < firstMs, `hit ${hitMs.toFixed(1)}ms must be faster than miss ${firstMs.toFixed(1)}ms`)
  assert.equal(second.total, first.total)
  assert.deepEqual(second.registry, first.registry)
  assert.deepEqual(second.items.map((item) => item.name), first.items.map((item) => item.name))
})

test('tools.list: every result-affecting parameter is part of the key', async (t) => {
  const { module, counters } = await toolsHarness(t)
  await module.methods['tools.list']({ days: 7 })
  const afterFirst = counters.definitions

  await module.methods['tools.list']({ days: 7, agentId: 'agent-a' })
  assert.ok(counters.definitions > afterFirst, 'agentId must not share a cache entry')

  const beforePresets = counters.definitions
  await module.methods['tools.list']({ days: 7, includePresets: true })
  assert.ok(counters.definitions > beforePresets, 'includePresets must not share a cache entry')

  const beforeHistory = counters.definitions
  await module.methods['tools.list']({ days: 7, includeHistory: false })
  assert.ok(counters.definitions > beforeHistory, 'includeHistory must not share a cache entry')

  const beforeWindow = counters.definitions
  await module.methods['tools.list']({ days: 30 })
  assert.ok(counters.definitions > beforeWindow, 'the day window must not share a cache entry')

  // Repeating one of those combinations is still a hit.
  const settled = counters.definitions
  const again = await module.methods['tools.list']({ days: 30 })
  assert.equal(again.cached, true)
  assert.equal(counters.definitions, settled)
})

test('tools.list: refresh:true recomputes and stores the fresh value', async (t) => {
  const { module, counters, sessions } = await toolsHarness(t)
  const first = await module.methods['tools.list']({ days: 7 })
  const definitionsAfterFirst = counters.definitions
  const readsAfterFirst = sessions.readSession

  const refreshed = await module.methods['tools.list']({ days: 7, refresh: true })
  assert.equal(refreshed.cached, false)
  assert.ok(counters.definitions > definitionsAfterFirst)
  assert.ok(sessions.readSession > readsAfterFirst)

  // refresh is not part of the key: the stored value is now the refreshed one.
  const definitionsAfterRefresh = counters.definitions
  const hit = await module.methods['tools.list']({ days: 7 })
  assert.equal(hit.cached, true)
  assert.equal(counters.definitions, definitionsAfterRefresh)
  assert.ok(first.generatedAt.length > 0)
})

test('tools.list: five concurrent identical calls run the scan once', async (t) => {
  const { module, counters, sessions } = await toolsHarness(t)
  const results = await Promise.all(
    Array.from({ length: 5 }, () => module.methods['tools.list']({ days: 7 })),
  )
  assert.equal(counters.definitions, 3, 'one scan reads the global and per-agent views once')
  assert.equal(sessions.listSessions, 1)
  assert.equal(sessions.readSession, SESSION_COUNT)
  assert.ok(results.every((result) => result.cached === false))
  assert.ok(results.every((result) => result.total === results[0].total))
  const stats = module.caches.inventory.stats()
  assert.equal(stats.inflight, 0)
  assert.equal(stats.coalesced, 4)
  assert.equal(stats.factoryRuns, 1)
})

test('tools.list: a thrown error is not cached (tools.detail with an unknown name)', async (t) => {
  const { module, counters } = await toolsHarness(t)
  const before = counters.definitions
  await assert.rejects(
    () => module.methods['tools.detail']({ name: 'does-not-exist' }),
    (error) => error.code === 'not_found',
  )
  const afterFirst = counters.definitions
  assert.ok(afterFirst > before)
  await assert.rejects(
    () => module.methods['tools.detail']({ name: 'does-not-exist' }),
    (error) => error.code === 'not_found',
  )
  assert.ok(counters.definitions > afterFirst, 'a rejected read must retry instead of serving a cached failure')
})

test('tools.list: TTL expiry (config.cacheTtlMs) recomputes the inventory', async (t) => {
  const { module, counters } = await toolsHarness(t, { cacheTtlMs: 25 })
  await module.methods['tools.list']({ days: 7 })
  const afterFirst = counters.definitions
  await delay(45)
  const expired = await module.methods['tools.list']({ days: 7 })
  assert.equal(expired.cached, false)
  assert.ok(counters.definitions > afterFirst, 'an expired entry must recompute')
  assert.equal(module.caches.inventory.stats().ttlMs, 25)
})

test('tools.list: init warms the first page load without blocking activation', async (t) => {
  const { module, counters } = await toolsHarness(t)
  assert.equal(module.probe().state, 'FULL')
  const started = performance.now()
  await module.init()
  const initMs = performance.now() - started
  assert.equal(module.probe().state, 'FULL', 'probe must not depend on the warm-up')
  assert.ok(initMs < 500, `init must return without waiting for the scan (took ${initMs.toFixed(1)}ms)`)
  await waitFor(() => module.caches.inventory.stats().entries > 0, 'tools warm-up')
  const definitionsAfterWarm = counters.definitions
  const warmed = await module.methods['tools.list']({ days: 7, includePresets: true })
  assert.equal(warmed.cached, true)
  assert.equal(counters.definitions, definitionsAfterWarm, 'the warmed entry must answer the first page load')
})

/* -------------------------------------------------------------------------- */
/* diagnostics.run                                                            */
/* -------------------------------------------------------------------------- */

/**
 * @param {import('node:test').TestContext} t
 * @param {{ cacheTtlMs?: number }} [options]
 */
async function diagnosticsHarness(t, options = {}) {
  const home = await makeTempHome(t)
  const counters = { listPlugins: 0, listSessions: 0 }
  const services = {
    pluginManager: {
      async listPlugins() {
        counters.listPlugins += 1
        await delay(2)
        return [{ moduleName: 'dsh-agent-control-center', entryId: 'acc', enabled: true, fiberPhase: 'active', patchId: 'patch-1' }]
      },
    },
    sessionQuery: {
      async listSessions() {
        counters.listSessions += 1
        return []
      },
    },
  }
  const core = buildCore(home, services, { cacheTtlMs: options.cacheTtlMs })
  return { module: createDiagnosticsModule(core), counters, core }
}

test('diagnostics.run: a repeat call hits the cache and reports cache counters', async (t) => {
  const { module, counters } = await diagnosticsHarness(t)
  const firstMs = performance.now()
  const first = await module.methods['diagnostics.run']({})
  const firstDuration = performance.now() - firstMs
  assert.equal(first.cached, false)
  assert.equal(first.cacheAgeMs, 0)
  assert.deepEqual(first.cache, { entries: 1, hits: 0, misses: 1, inflight: 0 })
  assert.equal(counters.listPlugins, 1)

  const hitMs = performance.now()
  const second = await module.methods['diagnostics.run']({})
  const hitDuration = performance.now() - hitMs
  assert.equal(second.cached, true)
  assert.ok(second.cacheAgeMs >= 0)
  assert.equal(second.cache.hits, 1)
  assert.equal(second.cache.misses, 1)
  assert.equal(second.cache.entries, 1)
  assert.equal(second.cache.inflight, 0)
  assert.equal(counters.listPlugins, 1, 'a hit must not re-probe the host')
  assert.equal(second.items.length, first.items.length)
  assert.equal(second.summary.total, first.summary.total)
  assert.ok(hitDuration < firstDuration, `hit ${hitDuration.toFixed(1)}ms must be faster than miss ${firstDuration.toFixed(1)}ms`)
})

test('diagnostics.run: group filtering keeps its own entry, and refresh recomputes', async (t) => {
  const { module, counters } = await diagnosticsHarness(t)
  const all = await module.methods['diagnostics.run']({})
  assert.equal(all.cache.entries, 1)

  const storage = await module.methods['diagnostics.run']({ group: 'storage' })
  assert.equal(storage.cached, false)
  assert.equal(storage.cache.entries, 2)
  assert.ok(storage.items.every((item) => item.group === 'storage'))
  assert.ok(storage.items.length < all.items.length)

  const probesAfterGroups = counters.listPlugins
  const storageHit = await module.methods['diagnostics.run']({ group: 'storage' })
  assert.equal(storageHit.cached, true)
  assert.equal(counters.listPlugins, probesAfterGroups)

  const sweepsBeforeRefresh = module.caches.report.stats().factoryRuns
  const refreshed = await module.methods['diagnostics.run']({ group: 'storage', refresh: true })
  assert.equal(refreshed.cached, false)
  assert.ok(module.caches.report.stats().factoryRuns > sweepsBeforeRefresh, 'refresh must re-run the probes')
})

test('diagnostics.run: five concurrent calls share one probe sweep', async (t) => {
  const { module, counters } = await diagnosticsHarness(t)
  const reports = await Promise.all(Array.from({ length: 5 }, () => module.methods['diagnostics.run']({})))
  assert.equal(counters.listPlugins, 1)
  assert.ok(reports.every((report) => report.cached === false))
  const stats = module.caches.report.stats()
  assert.equal(stats.factoryRuns, 1)
  assert.equal(stats.coalesced, 4)
  assert.equal(stats.inflight, 0)
})

test('diagnostics.summary: counts reuse a cached pass and are themselves cached', async (t) => {
  const { module, counters } = await diagnosticsHarness(t)
  const first = await module.methods['diagnostics.summary']({})
  assert.equal(first.cached, false)
  assert.equal(typeof first.error, 'number')
  const probesAfterFirst = counters.listPlugins
  const second = await module.methods['diagnostics.summary']({})
  assert.equal(second.cached, true)
  assert.equal(counters.listPlugins, probesAfterFirst)

  const refreshed = await module.methods['diagnostics.summary']({ refresh: true })
  assert.equal(refreshed.cached, false)
  assert.ok(counters.listPlugins > probesAfterFirst)
})

test('diagnostics.fix: a repair invalidates the cached documents', async (t) => {
  const { module, counters } = await diagnosticsHarness(t)
  const before = await module.methods['diagnostics.run']({})
  assert.equal(before.cache.entries, 1)
  const beforeItem = before.items.find((item) => item.id === 'storage.layout')
  assert.equal(beforeItem.status, 'error', 'the plugin home is not laid out yet')

  const fixed = await module.methods['diagnostics.fix']({ id: 'storage.layout' }, { perm: { authenticated: true } })
  assert.equal(fixed.fixed, true)
  assert.equal(module.caches.report.stats().entries, 0, 'a repair clears the cached report')
  assert.equal(module.caches.summary.stats().entries, 0)

  const probesBeforeRerun = counters.listPlugins
  const after = await module.methods['diagnostics.run']({})
  assert.equal(after.cached, false)
  assert.equal(after.items.find((item) => item.id === 'storage.layout').status, 'ok')
  assert.ok(counters.listPlugins > probesBeforeRerun)
})

test('diagnostics.run: init warms a full pass and probe() does not wait for it', async (t) => {
  const { module, counters } = await diagnosticsHarness(t)
  const started = performance.now()
  await module.init()
  const initMs = performance.now() - started
  assert.ok(initMs < 500, `init must not wait for the probe sweep (took ${initMs.toFixed(1)}ms)`)
  assert.equal(module.probe().state, 'FULL')
  await waitFor(() => module.caches.report.stats().entries > 0, 'diagnostics warm-up')
  await waitFor(() => module.caches.summary.stats().entries > 0, 'diagnostics summary warm-up')
  const probesAfterWarm = counters.listPlugins
  const report = await module.methods['diagnostics.run']({})
  assert.equal(report.cached, true)
  assert.equal(counters.listPlugins, probesAfterWarm)
  assert.equal(report.items.length > 0, true)
})

/* -------------------------------------------------------------------------- */
/* recovery.scan                                                              */
/* -------------------------------------------------------------------------- */

/**
 * @param {import('node:test').TestContext} t
 * @param {{ cacheTtlMs?: number, listThrows?: boolean }} [options]
 */
async function recoveryHarness(t, options = {}) {
  const home = await makeTempHome(t)
  const sessionQuery = countingSessionQuery({ listThrows: options.listThrows })
  const core = buildCore(home, { sessionQuery: sessionQuery.service }, { cacheTtlMs: options.cacheTtlMs })
  return { module: createRecoveryModule(core), sessions: sessionQuery.counters, core }
}

test('recovery.scan: the second identical scan is a cache hit with one log read', async (t) => {
  const { module, sessions } = await recoveryHarness(t)
  const started = performance.now()
  const first = await module.methods['recovery.scan']({})
  const firstMs = performance.now() - started
  assert.equal(first.cached, false)
  assert.equal(sessions.listSessions, 1)
  assert.equal(sessions.readSession, SESSION_COUNT)
  assert.ok(first.candidateCount > 0)

  const hitStarted = performance.now()
  const second = await module.methods['recovery.scan']({})
  const hitMs = performance.now() - hitStarted
  assert.equal(second.cached, true)
  assert.equal(sessions.listSessions, 1)
  assert.equal(sessions.readSession, SESSION_COUNT, 'a hit must not re-read session logs')
  assert.equal(second.candidateCount, first.candidateCount)
  assert.deepEqual(second.candidates, first.candidates)
  assert.ok(hitMs < firstMs, `hit ${hitMs.toFixed(1)}ms must be faster than miss ${firstMs.toFixed(1)}ms`)
  // Only the real scan is audited.
  const audit = await module.methods['recovery.audit']({})
  assert.equal(audit.entries.filter((entry) => entry.op === 'recovery.scan').length, 1)
})

test('recovery.scan: limit and refresh are handled without sharing a key', async (t) => {
  const { module, sessions } = await recoveryHarness(t)
  await module.methods['recovery.scan']({ limit: 2 })
  assert.equal(sessions.readSession, 2)
  await module.methods['recovery.scan']({ limit: 5 })
  assert.equal(sessions.readSession, 7, 'a different limit is a different entry')

  const hit = await module.methods['recovery.scan']({ limit: 2 })
  assert.equal(hit.cached, true)
  assert.equal(sessions.readSession, 7)

  const refreshed = await module.methods['recovery.scan']({ limit: 2, refresh: true })
  assert.equal(refreshed.cached, false)
  assert.equal(sessions.readSession, 9, 'refresh must re-read the session logs')
})

test('recovery.scan: five concurrent scans of one limit read the logs once', async (t) => {
  const { module, sessions } = await recoveryHarness(t)
  const results = await Promise.all(Array.from({ length: 5 }, () => module.methods['recovery.scan']({ limit: 30 })))
  assert.equal(sessions.listSessions, 1)
  assert.equal(sessions.readSession, SESSION_COUNT)
  assert.ok(results.every((result) => result.cached === false))
  const stats = module.caches.scan.stats()
  assert.equal(stats.coalesced, 4)
  assert.equal(stats.inflight, 0)
})

test('recovery.scan: a degraded scan is retried instead of cached', async (t) => {
  const { module, sessions } = await recoveryHarness(t, { listThrows: true })
  const first = await module.methods['recovery.scan']({})
  assert.equal(first.available, false)
  assert.match(first.reason, /读取会话列表失败/)
  assert.equal(sessions.listSessions, 1)
  const second = await module.methods['recovery.scan']({})
  assert.equal(second.available, false)
  assert.equal(sessions.listSessions, 2, 'a transient capability failure must not be cached')
  assert.equal(module.caches.scan.stats().entries, 0)
})

test('recovery.summary: reuses the scan cache and keeps its own five-minute entry out of the way', async (t) => {
  const { module, sessions } = await recoveryHarness(t)
  const first = await module.methods['recovery.summary']({})
  assert.equal(first.available, true)
  assert.deepEqual(first.candidates.available, true)
  assert.equal(first.lastScan.limit, 10)
  const readsAfterFirst = sessions.readSession
  const second = await module.methods['recovery.summary']({})
  assert.equal(second.lastScan.scanned, first.lastScan.scanned)
  assert.equal(sessions.readSession, readsAfterFirst, 'a repeated summary must not rescan')
  const refreshed = await module.methods['recovery.summary']({ refresh: true })
  assert.equal(refreshed.candidates.available, true)
  assert.ok(sessions.readSession > readsAfterFirst, 'refresh must rescan')
})

test('recovery.scan: init warms the default page scan without blocking activation', async (t) => {
  const { module, sessions } = await recoveryHarness(t)
  assert.equal((await module.probe()).state, 'PARTIAL')
  const started = performance.now()
  await module.init()
  const initMs = performance.now() - started
  assert.ok(initMs < 500, `init must not wait for the scan (took ${initMs.toFixed(1)}ms)`)
  assert.equal((await module.probe()).state, 'PARTIAL', 'probe must not depend on the warm-up')
  await waitFor(() => module.caches.scan.stats().entries > 0, 'recovery warm-up')
  const readsAfterWarm = sessions.readSession
  const scan = await module.methods['recovery.scan']({ limit: 30 })
  assert.equal(scan.cached, true)
  assert.equal(sessions.readSession, readsAfterWarm)
})

test('recovery.scan: cacheTtlMs=0 disables caching and the warm-up', async (t) => {
  const { module, sessions } = await recoveryHarness(t, { cacheTtlMs: 0 })
  await module.init()
  await delay(10)
  assert.equal(module.caches.scan.stats().entries, 0, 'a disabled cache must not store the warm-up')
  await module.methods['recovery.scan']({ limit: 2 })
  await module.methods['recovery.scan']({ limit: 2 })
  assert.equal(sessions.readSession, 4, 'ttl 0 means every call rescans')
  assert.equal(module.caches.scan.stats().ttlMs, 0)
})

test('cache: a hung factory times out instead of pinning the key forever', async (t) => {
  // The real budget is 30 s; the shape under test is "a pending factory is
  // released, later callers run their own factory, and the timeout is counted".
  const cache = createCache({ factoryTimeoutMs: 30 })
  let calls = 0
  const never = () => {
    calls += 1
    return new Promise(() => {})
  }
  const first = cache.resolve('hung', never)
  const second = cache.resolve('hung', never)
  await assert.rejects(first, /超时/)
  await assert.rejects(second, /超时/)
  assert.equal(calls, 1, 'the concurrent caller coalesced on the one factory run')
  // After the timeout the key is free again: a fresh factory runs and caches.
  const recovered = await cache.resolve('hung', async () => 'ok')
  assert.equal(recovered.value, 'ok')
  assert.equal((await cache.resolve('hung', async () => 'unused')).cached, true)
})

test('cache: the factory timeout settles its promise with nothing else on the loop', async () => {
  // CI caught this: with the guard timer unref'd, an otherwise-idle event loop
  // drains with the promise still pending, and node --test reports "Promise
  // resolution is still pending but the event loop has already resolved". A child
  // process is the only way to reproduce that condition honestly — the test
  // runner itself keeps timers alive.
  const { spawnSync } = await import('node:child_process')
  const script = `
    import { createCache } from ${JSON.stringify(new URL('../lib/core/cache.js', import.meta.url).href)}
    const cache = createCache({ factoryTimeoutMs: 25 })
    try {
      await cache.resolve('hung', () => new Promise(() => {}))
      console.log('settled:resolved')
    } catch (error) {
      console.log('settled:' + (/超时/.test(String(error)) ? 'timeout' : 'other'))
    }
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(child.status, 0, `child exited with ${child.status}: ${child.stderr}`)
  assert.match(String(child.stdout), /settled:timeout/, 'the timeout must fire instead of the loop draining')
})

test('cache: a factory that times out cannot overwrite the value a retry stored', async (t) => {
  // The abandoned run is still in flight when the retry succeeds. Without
  // invalidating it at timeout, it settles last and clobbers the fresh value.
  const cache = createCache({ factoryTimeoutMs: 20 })
  const slow = cache.resolve('race', () => new Promise((resolve) => setTimeout(() => resolve('SLOW'), 60)))
  await assert.rejects(slow, /超时/)
  const retry = await cache.resolve('race', async () => 'FAST')
  assert.equal(retry.value, 'FAST')
  await new Promise((resolve) => setTimeout(resolve, 80))
  const after = await cache.resolve('race', async () => 'UNUSED')
  assert.equal(after.value, 'FAST', 'the abandoned factory must not win the race')
  assert.equal(after.cached, true)
})
