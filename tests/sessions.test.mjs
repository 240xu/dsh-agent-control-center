/**
 * Module C (sessions) contract: listing/filtering/paging over the official
 * session-query corpus, archive state from the workspace registry alone,
 * per-item batch results, real-event detail statistics, lineage, and the
 * honestly disabled delete capability.
 *
 * Every fake service mirrors the host shape read from the 0.2.2-rc.5 sources
 * (`dsh-session-query/src/types.ts`, `dsh-workspace/src/index.ts`,
 * `dsh-agent/src/runtime-types.ts`, `dsh-session-persistence/src/index.ts`,
 * `dsh-session-projection-cache/src/index.ts`). No real `$DSH_HOME` is read
 * or written, and no real session is archived.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createSessionsModule from '../lib/modules/c-sessions.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const T0 = 1_700_000_000_000

/** @param {string} id @param {Record<string, unknown>} [overrides] */
function header(id, overrides = {}) {
  return { version: 4, id, createdAt: T0, isSeeded: false, ...overrides }
}

/** @param {string} id @param {Record<string, unknown>} [overrides] */
function record(id, overrides = {}) {
  const { headerOverrides, ...rest } = overrides
  return {
    header: header(id, headerOverrides ?? {}),
    live: overrides.live ?? false,
    persisted: overrides.persisted ?? true,
    ...(overrides.formatStatus === undefined ? {} : { formatStatus: overrides.formatStatus }),
    ...rest,
  }
}

/** `WorkspaceActiveSessionError` as the registry raises it before any write. */
function activeError(id) {
  const error = new Error(`cannot archive session '${id}': the session is active (turn)`)
  error.name = 'WorkspaceActiveSessionError'
  error.sessionId = id
  error.activity = [{ kind: 'turn' }]
  return error
}

function unknownError(id, verb = 'archive') {
  const error = new Error(`cannot ${verb} session '${id}': live sessions and session persistence hold no such session`)
  error.name = 'WorkspaceUnknownSessionError'
  error.sessionId = id
  return error
}

/** Session-query fake exposing exactly the methods this module uses. */
function fakeSessionQuery(options = {}) {
  const records = options.records ?? []
  const titles = options.titles ?? {}
  const events = options.events ?? {}
  const listEventsById = options.listEvents ?? {}
  const trace = options.trace
  const query = {
    listCalls: 0,
    readCalls: 0,
    titleCalls: [],
    /** @param {string} id @returns {boolean} */
    hasId(id) {
      return records.some((entry) => entry.header.id === id)
    },
    async listSessions() {
      query.listCalls += 1
      return records
    },
    async readTitleSnapshots(ids) {
      query.titleCalls.push([...ids])
      return ids.map((id) => ({
        sessionId: id,
        status: 'fulfilled',
        value: {
          session: header(id),
          ...(titles[id] === undefined
            ? {}
            : { title: { title: titles[id].title, updatedAt: titles[id].updatedAt ?? T0 + 1, eventSeq: 1, messageSeqs: [], source: { kind: 'fallback' } } }),
        },
      }))
    },
    async readSession(id) {
      query.readCalls += 1
      if (events[id] === undefined) {
        const error = new Error(`corrupt session ${id}`)
        error.code = 'SESSION_QUERY_CORRUPT_SESSION'
        throw error
      }
      return { session: header(id), inheritedEventCount: 0, events: events[id] }
    },
    async listEvents(id) {
      return listEventsById[id] ?? []
    },
    async traceSession(id) {
      if (trace === undefined) {
        const error = new Error(`no lineage for ${id}`)
        error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
        throw error
      }
      return trace
    },
    async searchSessions() {
      const error = new Error('session search is disabled: openAt "never"')
      error.code = 'SESSION_QUERY_SEARCH_DISABLED'
      throw error
    },
  }
  return query
}

/** `sessionProjectionCache` fake: zero-I/O views of title + lastPromptAt rows. */
function fakeProjectionCache(titles = {}, recencies = {}, stats = {}) {
  return {
    cachedSnapshot(target) {
      const id = target?.id
      const values = {}
      if (typeof titles[id] === 'string') values.title = titles[id]
      if (typeof recencies[id] === 'number') values.sessionListMetadata = { blank: false, lastPromptAt: recencies[id] }
      if (stats[id] !== undefined) values.sessionStats = stats[id]
      if (Object.keys(values).length === 0) return undefined
      return { asOfSeq: 3, values }
    },
  }
}

/** `sessionPersistence` fake: per-session artifact facts. */
function fakePersistence(facts = {}) {
  const snapshots = Object.entries(facts).map(([id, value]) => ({
    header: header(id),
    revision: `rev-${id}-${String(value.sizeBytes ?? 'none')}`,
    ...(typeof value.sizeBytes === 'number' ? { sizeBytes: value.sizeBytes } : {}),
    ...(typeof value.eventCount === 'number' ? { eventCount: value.eventCount } : {}),
  }))
  return {
    async list() {
      return snapshots
    },
    async stat(id) {
      return snapshots.find((snapshot) => snapshot.header.id === id)
    },
  }
}

/** `workspaceRegistry` fake: durable archive/pin sets plus workspace entities. */
function fakeWorkspaceRegistry(options = {}) {
  const archived = new Set(options.archived ?? [])
  const pinned = new Set(options.pinned ?? [])
  const workspaces = options.workspaces ?? []
  const active = new Set(options.active ?? [])
  const unknown = new Set(options.unknown ?? [])
  let inFlight = 0
  let maxInFlight = 0
  const registry = {
    archiveCalls: [],
    get archivedSessionIds() {
      return [...archived]
    },
    get pinnedSessionIds() {
      return [...pinned]
    },
    list() {
      return workspaces.map((workspace) => ({
        id: workspace.id,
        title: workspace.title,
        path: workspace.path ?? `/work/${workspace.id}`,
        sessionIds: workspace.sessionIds ?? [],
      }))
    },
    async archiveSession(id) {
      registry.archiveCalls.push(String(id))
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        // The real registry serializes every write through one operation chain.
        await new Promise((resolve) => setTimeout(resolve, 1))
        if (unknown.has(String(id))) throw unknownError(String(id), 'archive')
        if (active.has(String(id))) throw activeError(String(id))
        archived.add(String(id))
      } finally {
        inFlight -= 1
      }
    },
    async unarchiveSession(id) {
      registry.archiveCalls.push(String(id))
      await new Promise((resolve) => setTimeout(resolve, 1))
      archived.delete(String(id))
    },
  }
  Object.defineProperty(registry, 'maxInFlight', { get: () => maxInFlight })
  return registry
}

/** `agents` fake: live Agents with `status === 'running' | 'idle'`. */
function fakeAgents(statuses = {}) {
  const agents = Object.entries(statuses).map(([id, status]) => ({ id, status }))
  return {
    list() {
      return agents
    },
    get(id) {
      return agents.find((agent) => agent.id === id)
    },
  }
}

/**
 * @param {{ home: string, services?: Record<string, unknown> }} options
 * @returns {Record<string, any>}
 */
function buildCore(options) {
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(options.home, 'acc'), ...(options.config ?? {}) }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  return core
}

/** @param {number} ms @returns {Promise<void>} */
function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/* -------------------------------------------------------------------------- */
/* List                                                                       */
/* -------------------------------------------------------------------------- */

test('sessions.list: real rows from query + workspace + agents + persistence', async (t) => {
  const home = await makeTempHome(t)
  const records = [
    record('a1', { live: true, headerOverrides: { cwd: '/work/one' } }),
    record('a2'),
    record('a3', { headerOverrides: { cwd: '/work/one' } }),
    record('a4', { headerOverrides: { origin: 'subagent', parentSession: 'a1', delegationDepth: 1 } }),
  ]
  const query = fakeSessionQuery({ records, titles: { a2: { title: '折叠标题', updatedAt: T0 + 2000 } } })
  const core = buildCore({
    home,
    services: {
      sessionQuery: query,
      sessionProjectionCache: fakeProjectionCache({ a1: '阿尔法会话', a3: '无归属会话' }, { a1: T0 + 3000, a3: T0 + 1000 }),
      sessionPersistence: fakePersistence({ a1: { sizeBytes: 2048 }, a2: { sizeBytes: 512 }, a4: { sizeBytes: 64 } }),
      workspaceRegistry: fakeWorkspaceRegistry({
        workspaces: [{ id: 'ws1', title: '工作区一', sessionIds: ['a1', 'a3', 'a4'] }],
      }),
      agents: fakeAgents({ a1: 'running', a2: 'idle' }),
    },
  })
  const module = createSessionsModule(core)
  const data = await module.methods['sessions.list']({ currentSessionId: 'a2' })

  assert.equal(data.available, true)
  assert.equal(data.total, 4)
  assert.deepEqual(data.items.map((row) => row.id).sort(), ['a1', 'a2', 'a3', 'a4'])

  const a1 = data.items[0]
  assert.equal(a1.title, '阿尔法会话')
  assert.equal(a1.titleAvailable, true)
  assert.equal(a1.updatedAtSource, 'last-prompt')
  assert.equal(a1.updatedAt, T0 + 3000)
  assert.equal(a1.sizeBytes, 2048)
  assert.deepEqual(a1.workspace, { id: 'ws1', title: '工作区一' })
  assert.equal(a1.running, 'running')
  assert.equal(a1.live, true)
  assert.equal(a1.archived, false)
  assert.equal(a1.isCurrent, false)

  // a2's title exists only in its log: a plain listing never waits on that read,
  // so the first response reports it as unknown and the background fold fills it
  // for the next listing (a `refresh` or the next page view).
  const firstA2 = data.items.find((row) => row.id === 'a2')
  assert.equal(firstA2.title, null)
  assert.equal(firstA2.titleAvailable, false)
  assert.equal(firstA2.updatedAtSource, 'created')
  assert.equal(firstA2.updatedAt, T0)
  assert.equal(data.search.titleIndex.covered, 2)
  assert.equal(data.search.titleIndex.total, 4)
  assert.equal(data.search.titleIndex.complete, false)

  const foldDeadline = Date.now() + 2000
  while (query.titleCalls.length === 0 && Date.now() < foldDeadline) await delay(5)
  const folded = await module.methods['sessions.list']({ currentSessionId: 'a2' })
  assert.deepEqual(folded.items.map((row) => row.id), ['a1', 'a2', 'a3', 'a4'])
  const a2 = folded.items[1]
  assert.equal(a2.title, '折叠标题')
  assert.equal(a2.updatedAtSource, 'title')
  assert.equal(a2.updatedAt, T0 + 2000)
  assert.equal(a2.workspace, null)
  assert.equal(a2.running, 'idle')
  assert.equal(a2.isCurrent, true)

  const a3 = folded.items[2]
  assert.equal(a3.updatedAtSource, 'last-prompt')
  assert.equal(a3.running, 'not-live')

  const a4 = folded.items[3]
  assert.equal(a4.origin, 'subagent')
  assert.equal(a4.parentSessionId, 'a1')
  assert.equal(a4.delegationDepth, 1)
  assert.equal(a4.sizeBytes, 64)

  // `eventCount` is backend-dependent: absent here, so it must stay null, not 0.
  assert.equal(a1.eventCount, null)
  assert.equal(data.sizeSource.available, true)
  // Workspace grouping counts cover the whole filtered set, not just this page.
  assert.deepEqual(data.workspaces, [{ id: 'ws1', title: '工作区一', count: 3 }])
  assert.deepEqual(data.ungrouped, { count: 1 })
  // Full text is disabled by deployment config, and the module says so.
  assert.equal(data.search.mode, 'title-id')
  assert.equal(data.search.fulltext.available, false)
  assert.match(data.search.fulltext.reason, /禁用/)
  assert.equal(folded.search.titleIndex.covered, 3)
  assert.equal(folded.search.titleIndex.complete, false, 'a4 has no title anywhere, so coverage is partial')
  assert.equal(data.truncated, false)
  assert.equal(data.hasMore, false)
})

test('sessions.list: paging keeps total stable and reports truncation', async (t) => {
  const home = await makeTempHome(t)
  const records = Array.from({ length: 5 }, (_, index) => record(`p${index}`))
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records }),
      sessionProjectionCache: fakeProjectionCache({}, { p0: T0 + 500, p1: T0 + 400, p2: T0 + 300, p3: T0 + 200, p4: T0 + 100 }),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const first = await module.methods['sessions.list']({ page: 1, limit: 2 })
  assert.equal(first.total, 5)
  assert.deepEqual(first.items.map((row) => row.id), ['p0', 'p1'])
  assert.equal(first.truncated, true)
  assert.equal(first.hasMore, true)

  const last = await module.methods['sessions.list']({ page: 3, limit: 2 })
  assert.deepEqual(last.items.map((row) => row.id), ['p4'])
  assert.equal(last.truncated, false)
  assert.equal(last.hasMore, false)

  const beyond = await module.methods['sessions.list']({ page: 9, limit: 2 })
  assert.deepEqual(beyond.items, [])
  assert.equal(beyond.total, 5)
  assert.equal(beyond.hasMore, false)
})

test('sessions.list: archived tab, title/id search, and workspace filter stack', async (t) => {
  const home = await makeTempHome(t)
  const records = [
    record('session-alpha'),
    record('session-beta'),
    record('session-gamma'),
    record('delta'),
  ]
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records }),
      sessionProjectionCache: fakeProjectionCache({
        'session-alpha': 'Deploy checklist',
        'session-beta': 'Release notes',
        'session-gamma': 'deploy rollback',
      }),
      workspaceRegistry: fakeWorkspaceRegistry({
        archived: ['session-beta', 'session-gamma'],
        workspaces: [{ id: 'wsA', title: 'A', sessionIds: ['session-alpha', 'delta'] }],
      }),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)

  const archivedTab = await module.methods['sessions.list']({ archived: true })
  assert.deepEqual(archivedTab.items.map((row) => row.id), ['session-beta', 'session-gamma'])
  assert.equal(archivedTab.items.every((row) => row.archived === true), true)

  const byTitle = await module.methods['sessions.list']({ query: 'DEPLOY' })
  assert.deepEqual(byTitle.items.map((row) => row.id), ['session-alpha'])

  // ID substring search is case-insensitive too; beta is archived, so the
  // archived tab is the one that shows it.
  const byId = await module.methods['sessions.list']({ query: 'BETA', archived: true })
  assert.deepEqual(byId.items.map((row) => row.id), ['session-beta'])

  const combined = await module.methods['sessions.list']({ query: 'deploy', archived: true })
  assert.deepEqual(combined.items.map((row) => row.id), ['session-gamma'])

  const ungrouped = await module.methods['sessions.list']({ workspace: '__ungrouped__', archived: true })
  assert.deepEqual(ungrouped.items.map((row) => row.id).sort(), ['session-beta', 'session-gamma'])
  const ungroupedAll = await module.methods['sessions.list']({ workspace: '__ungrouped__' })
  assert.deepEqual(ungroupedAll.items.map((row) => row.id), [])

  const inWorkspace = await module.methods['sessions.list']({ workspace: 'wsA' })
  assert.deepEqual(inWorkspace.items.map((row) => row.id).sort(), ['delta', 'session-alpha'])
  assert.deepEqual(inWorkspace.workspaces, [{ id: 'wsA', title: 'A', count: 2 }])
  assert.deepEqual(inWorkspace.ungrouped, { count: 0 })
})

test('sessions.list: rejects malformed params instead of guessing', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records: [record('only')] }),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  await assert.rejects(() => module.methods['sessions.list']({ limit: 0 }), (error) => error.code === 'bad_request')
  await assert.rejects(() => module.methods['sessions.list']({ page: 1.5 }), (error) => error.code === 'bad_request')
  await assert.rejects(() => module.methods['sessions.list']({ archived: 'yes' }), (error) => error.code === 'bad_request')
  await assert.rejects(() => module.methods['sessions.list']({ query: 'x'.repeat(201) }), (error) => error.code === 'bad_request')
  await assert.rejects(() => module.methods['sessions.list'](JSON.parse('{"__proto__":{"x":1}}')), (error) => error.code === 'bad_request')
})

test('sessions.list: a host without session-query fails loudly', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({ home, services: { workspaceRegistry: fakeWorkspaceRegistry() } })
  const module = createSessionsModule(core)
  await assert.rejects(
    () => module.methods['sessions.list']({}),
    (error) => error.code === 'not_supported' && /sessionQuery/.test(error.message),
  )
})

test('sessions.list: 520 sessions page in bounded slices', async (t) => {
  const home = await makeTempHome(t)
  const records = Array.from({ length: 520 }, (_, index) => record(`bulk-${String(index).padStart(4, '0')}`))
  const recencies = Object.create(null)
  for (let index = 0; index < records.length; index += 1) recencies[records[index].header.id] = T0 + (records.length - index) * 10
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records }),
      sessionProjectionCache: fakeProjectionCache({}, recencies),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const started = Date.now()
  const first = await module.methods['sessions.list']({ page: 1, limit: 50 })
  const middle = await module.methods['sessions.list']({ page: 6, limit: 50 })
  const last = await module.methods['sessions.list']({ page: 11, limit: 50 })
  assert.equal(first.total, 520)
  assert.equal(first.items.length, 50)
  assert.equal(first.truncated, true)
  assert.equal(first.items[0].id, 'bulk-0000')
  assert.equal(middle.items.length, 50)
  assert.equal(middle.items[0].id, 'bulk-0250')
  assert.equal(last.items.length, 20)
  assert.equal(last.hasMore, false)
  assert.equal(last.items.at(-1).id, 'bulk-0519')
  assert.ok(Date.now() - started < 5000, 'paging 520 sessions must stay interactive')
})

/* -------------------------------------------------------------------------- */
/* Corpus snapshot cache                                                      */
/* -------------------------------------------------------------------------- */

test('sessions.list: one corpus scan is reused, invalidated by a write, and forced by refresh', async (t) => {
  const home = await makeTempHome(t)
  const records = [record('a1'), record('a2')]
  const query = fakeSessionQuery({ records })
  const persistence = fakePersistence({ a1: { sizeBytes: 2048 } })
  let persistenceListCalls = 0
  const countingPersistence = {
    async list() {
      persistenceListCalls += 1
      return persistence.list()
    },
    async stat(id) {
      return persistence.stat(id)
    },
  }
  const core = buildCore({
    home,
    services: { sessionQuery: query, sessionPersistence: countingPersistence, workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  })
  const module = createSessionsModule(core)

  // The persistence listing is a second full scan with a slower change rate, so
  // it lives longer than the listing snapshot (both are reported to callers).
  assert.equal(module.caches.corpus.stats().ttlMs, 2000)
  assert.equal(module.caches.persistence.stats().ttlMs, 30000)

  const first = await module.methods['sessions.list']({})
  assert.equal(first.cached, false, 'the first listing reads the host')
  assert.equal(query.listCalls, 1)
  assert.equal(persistenceListCalls, 1)

  const second = await module.methods['sessions.list']({ page: 2, limit: 1 })
  assert.equal(second.cached, true, 'a listing inside the snapshot lifetime reuses it')
  assert.equal(typeof second.cacheAgeMs, 'number')
  assert.equal(query.listCalls, 1, 'the host corpus is read once inside the snapshot lifetime')
  assert.equal(persistenceListCalls, 1, 'the persistence facts are read once too')

  const forced = await module.methods['sessions.list']({ refresh: true })
  assert.equal(forced.cached, false)
  assert.equal(query.listCalls, 2, 'refresh re-reads the host')
  assert.equal(persistenceListCalls, 2)

  // A write through this module invalidates the snapshot instead of letting the
  // next listing serve state that predates it.
  const archived = await module.methods['sessions.archive']({ ids: ['a1'] }, { perm: { authenticated: true } })
  assert.equal(archived.changed, 1)
  const after = await module.methods['sessions.list']({ archived: true })
  assert.equal(query.listCalls, 3, 'a successful archive write drops the snapshot')
  assert.deepEqual(after.items.map((row) => row.id), ['a1'])
  assert.equal(after.items[0].archived, true)
})

test('sessions.list: the snapshot lifetime follows config.cacheTtlMs', async (t) => {
  // 0 disables reuse: every listing re-reads the host.
  const disabledHome = await makeTempHome(t)
  const disabledQuery = fakeSessionQuery({ records: [record('d1')] })
  const disabled = createSessionsModule(buildCore({
    home: disabledHome,
    config: { cacheTtlMs: 0 },
    services: { sessionQuery: disabledQuery, workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  }))
  await disabled.methods['sessions.list']({})
  await disabled.methods['sessions.list']({})
  assert.equal(disabledQuery.listCalls, 2, 'cacheTtlMs:0 must not store a snapshot')

  // A short lifetime expires on its own.
  const shortHome = await makeTempHome(t)
  const shortQuery = fakeSessionQuery({ records: [record('s1')] })
  const short = createSessionsModule(buildCore({
    home: shortHome,
    config: { cacheTtlMs: 1 },
    services: { sessionQuery: shortQuery, workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  }))
  const first = await short.methods['sessions.list']({})
  assert.equal(first.cached, false)
  await delay(5)
  const expired = await short.methods['sessions.list']({})
  assert.equal(expired.cached, false)
  assert.equal(shortQuery.listCalls, 2, 'an expired snapshot is re-read, never served as fresh')
})

test('sessions.summary: a page that reads summary and list pays for one corpus scan', async (t) => {
  const home = await makeTempHome(t)
  const query = fakeSessionQuery({ records: [record('a1'), record('a2')] })
  const core = buildCore({
    home,
    services: {
      sessionQuery: query,
      sessionProjectionCache: fakeProjectionCache({ a1: '标题一' }),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const [summary, list] = await Promise.all([
    module.methods['sessions.summary'](),
    module.methods['sessions.list']({}),
  ])
  assert.equal(summary.counts.total, 2)
  assert.equal(list.total, 2)
  assert.equal(query.listCalls, 1, 'concurrent summary + list share the in-flight corpus scan')
})

/* -------------------------------------------------------------------------- */
/* Fold budget and unavailable-path null semantics                            */
/* -------------------------------------------------------------------------- */

test('sessions.list: a title the fold cannot prove stays null, never a placeholder', async (t) => {
  const home = await makeTempHome(t)
  const records = [record('untitled', { headerOverrides: { createdAt: T0 } })]
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records }),
      sessionProjectionCache: fakeProjectionCache(),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const data = await module.methods['sessions.list']({})
  const row = data.items[0]
  // The host answered "no title event": the field stays null, and recency is the
  // creation time rather than a fabricated zero.
  assert.equal(row.title, null)
  assert.equal(row.titleAvailable, false)
  assert.equal(row.updatedAtSource, 'created')
  assert.equal(row.updatedAt, T0)
  assert.equal(data.search.titleIndex.covered, 0)
  assert.equal(data.search.titleIndex.complete, false)

  // A host that refuses the title read degrades the same way and never fails the listing.
  const failingHome = await makeTempHome(t)
  const failing = fakeSessionQuery({ records: [record('refused', { headerOverrides: { createdAt: T0 } })] })
  failing.readTitleSnapshots = async () => { throw new Error('title read refused') }
  const degraded = createSessionsModule(buildCore({
    home: failingHome,
    services: { sessionQuery: failing, sessionProjectionCache: fakeProjectionCache(), workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  }))
  const degradedData = await degraded.methods['sessions.list']({})
  assert.equal(degradedData.items[0].title, null)
  assert.equal(degradedData.items[0].titleAvailable, false)
  assert.equal(degradedData.items[0].updatedAt, T0)

  // No title-fold capability at all is also "unknown", not "untitled".
  const bareHome = await makeTempHome(t)
  const bare = fakeSessionQuery({ records: [record('bare', { headerOverrides: { createdAt: T0 } })] })
  delete bare.readTitleSnapshots
  const bareModule = createSessionsModule(buildCore({
    home: bareHome,
    services: { sessionQuery: bare, workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  }))
  const bareData = await bareModule.methods['sessions.list']({})
  assert.equal(bareData.items[0].title, null)
  assert.equal(bareData.items[0].titleAvailable, false)
})

test('sessions.list: a plain listing never waits on title reads, and the background fill is capped', async (t) => {
  const home = await makeTempHome(t)
  const records = Array.from({ length: 40 }, (_, index) => record(`b${String(index).padStart(2, '0')}`))
  /** @type {Record<string, { title: string }>} */
  const titles = {}
  for (const entry of records) titles[entry.header.id] = { title: `标题 ${entry.header.id}` }
  const query = fakeSessionQuery({ records, titles })
  // A real fold reads stored logs; the delay keeps the background pass from
  // finishing before the response is assembled, which is what a real corpus does.
  // `foldFinishedAt` records whether the pass ran to completion before the
  // listing returned — evidence of ordering, which a wall-clock budget cannot
  // give on a loaded machine.
  let foldFinishedAt = 0
  const readTitleSnapshots = query.readTitleSnapshots
  query.readTitleSnapshots = async (ids) => {
    await delay(200)
    const titles = await readTitleSnapshots(ids)
    foldFinishedAt = Date.now()
    return titles
  }
  const core = buildCore({
    home,
    services: { sessionQuery: query, workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  })
  const module = createSessionsModule(core)

  const started = Date.now()
  const first = await module.methods['sessions.list']({ limit: 50 })
  // The fold takes 200 ms; a listing that waited for it would have finished the
  // pass first. The budget below only guards against a catastrophic block.
  assert.equal(foldFinishedAt, 0, 'the listing returned before the title fold finished')
  assert.ok(Date.now() - started < 1500, 'the listing must not wait for the title fold')
  // Every title exists only in its log, so a plain listing reports them unknown
  // and keeps null, never an empty string or a zero timestamp.
  assert.equal(first.search.titleIndex.covered, 0)
  assert.equal(first.search.titleIndex.complete, false)
  assert.equal(first.items.length, 40)
  for (const row of first.items) {
    assert.equal(row.title, null)
    assert.equal(row.titleAvailable, false)
    assert.equal(row.updatedAtSource, 'created')
    assert.equal(row.updatedAt, T0)
  }

  // The background fill is capped by TITLE_FOLD_BACKGROUND_MAX (20): the next
  // listing sees those titles, the remaining twenty stay null until a later pass.
  const deadline = Date.now() + 3000
  let second = await module.methods['sessions.list']({ limit: 50 })
  while (second.search.titleIndex.covered === 0 && Date.now() < deadline) {
    await delay(5)
    second = await module.methods['sessions.list']({ limit: 50 })
  }
  assert.equal(second.search.titleIndex.covered, 20, 'the background pass folds one bounded batch')
  assert.equal(second.search.titleIndex.complete, false)
  assert.equal(second.items.filter((row) => row.title === null).length, 20)
  for (const row of second.items.filter((entry) => entry.title === null)) {
    assert.equal(row.titleAvailable, false)
    assert.equal(row.updatedAt, T0)
  }
})

test('sessions.list: a healthy title projection never triggers a fold scan', async (t) => {
  const home = await makeTempHome(t)
  const records = [record('t1'), record('t2'), record('t3')]
  const query = fakeSessionQuery({ records })
  const core = buildCore({
    home,
    services: {
      sessionQuery: query,
      sessionProjectionCache: fakeProjectionCache({ t1: '标题一', t2: '标题二', t3: '标题三' }),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const data = await module.methods['sessions.list']({})
  assert.equal(data.search.titleIndex.covered, 3)
  assert.equal(data.search.titleIndex.complete, true)
  // Let any scheduled fold start, then prove none did: the projection cache
  // answered for the whole corpus, so a store scan would only prove absences.
  await delay(20)
  assert.equal(query.titleCalls.length, 0, 'no log reads when the projection cache answers for the corpus')
})

test('sessions.detail: a session created after the snapshot is found by re-reading, not a 404', async (t) => {
  const home = await makeTempHome(t)
  const records = [record('old')]
  const query = fakeSessionQuery({ records })
  const core = buildCore({
    home,
    services: { sessionQuery: query, workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  })
  const module = createSessionsModule(core)
  await module.methods['sessions.list']({})
  assert.equal(query.listCalls, 1)

  records.push(record('brand-new'))
  const detail = await module.methods['sessions.detail']({ sessionId: 'brand-new' })
  assert.equal(detail.session.id, 'brand-new')
  assert.equal(query.listCalls, 2, 'an unknown id forces one re-read before 404')
})

/* -------------------------------------------------------------------------- */
/* Archive / unarchive                                                        */
/* -------------------------------------------------------------------------- */

test('sessions.archive: batches of 20, per-item results, serialized writes', async (t) => {
  const home = await makeTempHome(t)
  const ids = Array.from({ length: 25 }, (_, index) => `s${index}`)
  const registry = fakeWorkspaceRegistry({
    archived: ['s7'],
    active: ['s3'],
    unknown: ['s9'],
  })
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records: ids.map((id) => record(id)) }),
      workspaceRegistry: registry,
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const result = await module.methods['sessions.archive']({ ids }, { perm: { authenticated: true } })

  assert.equal(result.available, true)
  assert.equal(result.mode, 'archive')
  assert.equal(result.requested, 25)
  assert.equal(result.batches, 2)
  assert.equal(result.results.length, 25)
  assert.deepEqual(result.failedIds, ['s3', 's9'])
  assert.equal(registry.maxInFlight, 1, 'archive writes must be serialized')

  const byId = new Map(result.results.map((entry) => [entry.id, entry]))
  assert.equal(byId.get('s0').ok, true)
  assert.equal(byId.get('s0').changed, true)
  assert.equal(byId.get('s7').ok, true)
  assert.equal(byId.get('s7').changed, false)
  assert.equal(byId.get('s7').code, 'already_archived')
  assert.equal(byId.get('s3').ok, false)
  assert.equal(byId.get('s3').code, 'conflict')
  assert.deepEqual(byId.get('s3').activity, ['turn'])
  assert.match(byId.get('s3').message, /运行/)
  assert.equal(byId.get('s9').ok, false)
  assert.equal(byId.get('s9').code, 'not_found')
  assert.equal(result.archivedSessionIds.length > 0, true)

  // Retrying only the failures must not re-run the successful items.
  const before = registry.archiveCalls.length
  const retry = await module.methods['sessions.archive']({ ids: result.failedIds }, { perm: { authenticated: true } })
  assert.equal(retry.requested, 2)
  assert.deepEqual(retry.failedIds, ['s3', 's9'])
  assert.equal(registry.archiveCalls.length - before, 2, 'retry touches failed ids only')
})

test('sessions.unarchive: idempotent per item and reverses the archive set', async (t) => {
  const home = await makeTempHome(t)
  const registry = fakeWorkspaceRegistry({ archived: ['x1', 'x2'] })
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records: [record('x1'), record('x2'), record('x3')] }),
      workspaceRegistry: registry,
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const result = await module.methods['sessions.unarchive']({ ids: ['x1', 'x2', 'x3'] }, { perm: { authenticated: true } })
  assert.equal(result.mode, 'unarchive')
  assert.equal(result.ok, 3)
  const byId = new Map(result.results.map((entry) => [entry.id, entry]))
  assert.equal(byId.get('x1').changed, true)
  assert.equal(byId.get('x1').code, 'unarchived')
  assert.equal(byId.get('x3').changed, false)
  assert.equal(byId.get('x3').code, 'not_archived')
  assert.deepEqual(result.archivedSessionIds, [])
})

test('sessions.archive: degrades per item when the registry is missing', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({ home, services: { sessionQuery: fakeSessionQuery({ records: [record('only')] }) } })
  const module = createSessionsModule(core)
  const result = await module.methods['sessions.archive']({ ids: ['only'] }, { perm: { authenticated: true } })
  assert.equal(result.results[0].ok, false)
  assert.equal(result.results[0].code, 'unavailable')
  assert.match(result.results[0].message, /workspaceRegistry/)
  assert.deepEqual(result.failedIds, ['only'])
})

test('sessions.archive: requires an authenticated request context', async (t) => {
  const home = await makeTempHome(t)
  const registry = fakeWorkspaceRegistry()
  const core = buildCore({ home, services: { workspaceRegistry: registry, agents: fakeAgents({}) } })
  const module = createSessionsModule(core)
  await assert.rejects(
    () => module.methods['sessions.archive']({ ids: ['a'] }, { perm: { authenticated: false } }),
    (error) => error.code === 'forbidden',
  )
  await assert.rejects(() => module.methods['sessions.archive']({ ids: [] }), (error) => error.code === 'bad_request')
  await assert.rejects(() => module.methods['sessions.archive']({ ids: [1, 2] }), (error) => error.code === 'bad_request')
})

/* -------------------------------------------------------------------------- */
/* Detail                                                                     */
/* -------------------------------------------------------------------------- */

/** One realistic raw-log slice exercising every statistic the module reports. */
function detailEvents() {
  let seq = 0
  /** @param {string} type @param {object} data @param {number} [time] */
  const event = (type, data, time = T0 + seq) => ({ type, seq: (seq += 1), time, data })
  return [
    event('turn/start', { turn: 1 }),
    event('step/start', { turn: 1, step: 1 }),
    event('user/message', { source: { kind: 'user' }, message: { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', attachment: { id: 'img-1' } }] } }),
    event('assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, stream: [] }),
    event('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'web_fetch', arguments: JSON.stringify({ url: 'https://example.com/a' }) }),
    event('tool/result', { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'body' }], toolCallId: 'c1' } }),
    event('turn/end', { turn: 1, reason: { kind: 'stop' } }),
    event('turn/start', { turn: 2 }),
    event('step/start', { turn: 2, step: 1 }),
    event('user/message', { source: { kind: 'agent' }, message: { role: 'user', content: [{ type: 'file', attachment: { id: 'file-1' } }] } }),
    event('assistant/message', { turn: 2, step: 1, interrupted: true, message: { role: 'assistant', content: [] }, stream: [] }),
    event('tool/call', { turn: 2, step: 1, callId: 'c2', name: 'write', arguments: JSON.stringify({ file_path: '/tmp/out.txt', content: 'x' }) }),
    event('tool/result', { turn: 2, step: 1, message: { role: 'tool', content: [], toolCallId: 'c2', isError: false } }),
    event('tool/call', { turn: 2, step: 1, callId: 'c3', name: 'edit', arguments: JSON.stringify({ file_path: '/tmp/failed.txt', old_string: 'a', new_string: 'b' }) }),
    event('tool/result', { turn: 2, step: 1, message: { role: 'tool', content: [], toolCallId: 'c3', isError: true } }),
    event('tool/call', {
      turn: 2,
      step: 1,
      callId: 'c4',
      name: 'apply_patch',
      arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: /tmp/a.ts\n@@\n-old\n+new\n*** Add File: /tmp/b.ts\n+hello\n*** End Patch' }),
    }),
    event('tool/result', { turn: 2, step: 1, message: { role: 'tool', content: [], toolCallId: 'c4', isError: false } }),
    event('tool/call', { turn: 2, step: 1, callId: 'c5', name: 'web_search', arguments: JSON.stringify({ query: 'dsh harness' }) }),
    event('tool/result', { turn: 2, step: 1, message: { role: 'tool', content: [], toolCallId: 'c5', isError: false } }),
    event('tool/call', { turn: 2, step: 1, callId: 'c6', name: 'bash', arguments: JSON.stringify({ command: 'echo hi > /tmp/shell.txt' }) }),
    event('tool/result', { turn: 2, step: 1, message: { role: 'tool', content: [], toolCallId: 'c6', isError: false } }),
    event('tool/call', { turn: 2, step: 1, callId: 'c7', name: 'str_replace_editor', arguments: JSON.stringify({ command: 'view', path: '/tmp/view-only.txt' }) }),
    event('tool/result', { turn: 2, step: 1, message: { role: 'tool', content: [], toolCallId: 'c7', isError: false } }),
  ]
}

function detailTrace() {
  const parent = record('parent-1', { headerOverrides: { createdAt: T0 - 1000 } })
  const fork = record('child-fork', { headerOverrides: { isSeeded: true, parentSession: 'target-1' } })
  const subagent = record('child-sub', { headerOverrides: { origin: 'subagent', parentSession: 'child-fork', delegationDepth: 1 } })
  return {
    complete: true,
    root: parent,
    target: record('target-1'),
    ancestors: [parent],
    descendants: [{ session: fork, descendants: [{ session: subagent, descendants: [] }] }],
  }
}

test('sessions.detail: every statistic comes from real events', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({
        records: [record('target-1')],
        titles: { 'target-1': { title: '详细会话' } },
        events: { 'target-1': detailEvents() },
        trace: detailTrace(),
      }),
      sessionProjectionCache: fakeProjectionCache({ 'target-1': '详细会话', 'parent-1': '父会话', 'child-fork': '分叉' }, { 'target-1': T0 + 5000 }),
      sessionPersistence: fakePersistence({ 'target-1': { sizeBytes: 4096 } }),
      workspaceRegistry: fakeWorkspaceRegistry({ archived: ['target-1'], workspaces: [{ id: 'ws1', title: '工作区', sessionIds: ['target-1'] }] }),
      agents: fakeAgents({ 'target-1': 'running' }),
    },
  })
  const module = createSessionsModule(core)
  const detail = await module.methods['sessions.detail']({ sessionId: 'target-1' })

  assert.equal(detail.available, true)
  assert.equal(detail.session.id, 'target-1')
  assert.equal(detail.session.title, '详细会话')
  assert.equal(detail.session.sizeBytes, 4096)
  assert.equal(detail.session.archived, true)
  assert.equal(detail.session.running, 'running')
  assert.deepEqual(detail.session.workspace, { id: 'ws1', title: '工作区' })

  assert.equal(detail.stats.available, true)
  assert.equal(detail.stats.source, 'events')
  assert.equal(detail.stats.turns, 2)
  assert.equal(detail.stats.steps, 2)
  assert.equal(detail.stats.userMessages, 2)
  assert.equal(detail.stats.humanUserMessages, 1)
  assert.equal(detail.stats.injectedUserMessages, 1)
  assert.equal(detail.stats.replies, 2)
  assert.equal(detail.stats.interruptedReplies, 1)
  assert.equal(detail.stats.toolCalls, 7)
  assert.equal(detail.stats.toolResults, 7)
  assert.equal(detail.stats.toolErrors, 1)
  assert.deepEqual(detail.stats.attachments, { available: true, images: 1, files: 1, total: 2 })

  assert.equal(detail.toolUsage.items.length, 7)
  assert.deepEqual(detail.toolUsage.items.find((entry) => entry.name === 'apply_patch'), { name: 'apply_patch', count: 1 })

  assert.equal(detail.web.items.length, 2)
  const fetched = detail.web.items.find((entry) => entry.tool === 'web_fetch')
  assert.equal(fetched.url, 'https://example.com/a')
  const searched = detail.web.items.find((entry) => entry.tool === 'web_search')
  assert.equal(searched.query, 'dsh harness')

  const filePaths = detail.files.items.map((entry) => entry.path).sort()
  assert.deepEqual(filePaths, ['/tmp/a.ts', '/tmp/b.ts', '/tmp/out.txt'])
  assert.equal(detail.files.items.every((entry) => entry.confirmed === true), true)

  assert.equal(detail.lineage.available, true)
  assert.equal(detail.lineage.complete, true)
  assert.equal(detail.lineage.root.id, 'parent-1')
  assert.deepEqual(detail.lineage.parents.map((node) => node.id), ['parent-1'])
  assert.deepEqual(detail.lineage.children.map((node) => [node.id, node.kind, node.depth]), [
    ['child-fork', 'fork', 1],
    ['child-sub', 'subagent', 2],
  ])
  assert.equal(detail.lineage.counts.forks, 1)
  assert.equal(detail.lineage.counts.subagents, 1)
  assert.equal(detail.lineage.target.title, '详细会话')
  assert.equal(detail.lineage.parents[0].title, '父会话')
  assert.equal(detail.lineage.truncated, false)

  assert.equal(detail.references.available, false)
  assert.match(detail.references.reason, /跨会话引用/)
  assert.equal(detail.eventScan.available, true)
  assert.equal(detail.eventScan.eventCount, detailEvents().length)
  assert.equal(detail.eventScan.truncated, false)
})

test('sessions.detail: response bounds hold (files 200, fetch 50, tool names 100)', async (t) => {
  const home = await makeTempHome(t)
  const events = []
  let seq = 0
  /** @param {string} name @param {object} args @param {boolean} error */
  const call = (name, args, error = false) => {
    const callId = `call-${seq}`
    events.push({ type: 'tool/call', seq: (seq += 1), time: T0, data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) } })
    events.push({ type: 'tool/result', seq: (seq += 1), time: T0, data: { turn: 1, step: 1, message: { role: 'tool', content: [], toolCallId: callId, isError: error } } })
  }
  for (let index = 0; index < 210; index += 1) call('write', { file_path: `/tmp/file-${index}.txt`, content: 'x' })
  for (let index = 0; index < 60; index += 1) call('web_fetch', { url: `https://example.com/${index}` })
  for (let index = 0; index < 120; index += 1) call(`custom_tool_${index}`, {})
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records: [record('big')], events: { big: events }, trace: detailTrace() }),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const detail = await module.methods['sessions.detail']({ sessionId: 'big' })
  assert.equal(detail.files.items.length, 200)
  assert.equal(detail.files.truncated, true)
  assert.equal(detail.web.items.length, 50)
  assert.equal(detail.web.truncated, true)
  assert.equal(detail.toolUsage.items.length, 100)
  assert.equal(detail.toolUsage.truncated, true)
  assert.equal(detail.stats.toolCalls, 390)
})

test('sessions.detail: a failing full-log read degrades to type-only counts', async (t) => {
  const home = await makeTempHome(t)
  const listEvents = [
    { type: 'turn/start', seq: 0 },
    { type: 'step/start', seq: 1 },
    { type: 'user/message', seq: 2 },
    { type: 'assistant/message', seq: 3 },
    { type: 'tool/call', seq: 4 },
    { type: 'tool/result', seq: 5 },
  ]
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records: [record('broken')], listEvents: { broken: listEvents }, trace: detailTrace() }),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const detail = await module.methods['sessions.detail']({ sessionId: 'broken' })
  assert.equal(detail.stats.available, true)
  assert.equal(detail.stats.source, 'listEvents')
  assert.equal(detail.stats.turns, 1)
  assert.equal(detail.stats.steps, 1)
  assert.equal(detail.stats.userMessages, 1)
  assert.equal(detail.stats.replies, 1)
  assert.equal(detail.stats.toolCalls, 1)
  assert.equal(detail.stats.attachments.available, false)
  assert.equal(detail.eventScan.available, false)
  assert.match(detail.eventScan.reason, /完整日志/)
  assert.equal(detail.toolUsage.available, false)
  assert.equal(detail.files.available, false)
  assert.equal(detail.lineage.available, true)
})

test('sessions.detail: oversized logs skip the event scan and say why', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records: [record('huge')], trace: detailTrace() }),
      sessionProjectionCache: fakeProjectionCache({}, {}, { huge: { turns: 12, steps: 34, llmMs: 1, toolMs: 2, ttftMs: 3, ttftSteps: 1, decodeMs: 4, decodeTokens: 5 } }),
      sessionPersistence: fakePersistence({ huge: { sizeBytes: 30 * 1024 * 1024 } }),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const detail = await module.methods['sessions.detail']({ sessionId: 'huge' })
  assert.equal(detail.stats.available, true)
  assert.equal(detail.stats.source, 'projection')
  assert.equal(detail.stats.turns, 12)
  assert.equal(detail.stats.steps, 34)
  assert.equal(detail.stats.attachments.available, false)
  assert.equal(detail.eventScan.available, false)
  assert.match(detail.eventScan.reason, /超过/)
  assert.equal(detail.toolUsage.available, false)
})

test('sessions.detail: unknown session is a 404, not an empty shell', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({
    home,
    services: { sessionQuery: fakeSessionQuery({ records: [record('known')] }), workspaceRegistry: fakeWorkspaceRegistry() },
  })
  const module = createSessionsModule(core)
  await assert.rejects(
    () => module.methods['sessions.detail']({ sessionId: 'missing' }),
    (error) => error.code === 'not_found' && /missing/.test(error.message),
  )
  await assert.rejects(() => module.methods['sessions.detail']({}), (error) => error.code === 'bad_request')
})

test('sessions.trace: lineage only, and an unavailable trace is reported', async (t) => {
  const home = await makeTempHome(t)
  const withTrace = buildCore({
    home,
    services: { sessionQuery: fakeSessionQuery({ records: [record('target-1')], trace: detailTrace() }), workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  })
  const traced = await createSessionsModule(withTrace).methods['sessions.trace']({ sessionId: 'target-1' })
  assert.equal(traced.lineage.available, true)
  assert.equal(traced.lineage.children.length, 2)

  const withoutTrace = buildCore({
    home,
    services: { sessionQuery: fakeSessionQuery({ records: [record('target-1')] }), workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  })
  const degraded = await createSessionsModule(withoutTrace).methods['sessions.trace']({ sessionId: 'target-1' })
  assert.equal(degraded.lineage.available, false)
  assert.match(degraded.lineage.reason, /谱系/)
})

/* -------------------------------------------------------------------------- */
/* Summary, probe, delete capability                                          */
/* -------------------------------------------------------------------------- */

test('sessions.summary: counts, capability facts, and the disabled delete reason', async (t) => {
  const home = await makeTempHome(t)
  const records = [
    record('s1', { live: true }),
    record('s2'),
    record('s3', { headerOverrides: { origin: 'subagent', parentSession: 's1' } }),
    record('s4', { headerOverrides: { isSeeded: true } }),
  ]
  const core = buildCore({
    home,
    services: {
      sessionQuery: fakeSessionQuery({ records }),
      sessionProjectionCache: fakeProjectionCache(),
      workspaceRegistry: fakeWorkspaceRegistry({ archived: ['s2'], pinned: ['s1'], workspaces: [{ id: 'ws1', title: 'W', sessionIds: ['s1', 's2'] }] }),
      agents: fakeAgents({ s1: 'running', s2: 'idle' }),
    },
  })
  const module = createSessionsModule(core)
  const summary = await module.methods['sessions.summary']()

  assert.equal(summary.available, true)
  assert.equal(summary.counts.total, 4)
  assert.equal(summary.counts.archived, 1)
  assert.equal(summary.counts.pinned, 1)
  assert.equal(summary.counts.running, 1)
  assert.equal(summary.counts.live, 1)
  assert.equal(summary.counts.subagents, 1)
  assert.equal(summary.counts.forks, 1)
  assert.equal(summary.counts.ungrouped, 2)
  assert.deepEqual(summary.workspaceCounts, [{ id: 'ws1', title: 'W', count: 2 }])
  assert.equal(summary.search.mode, 'title-id')
  assert.equal(summary.search.fulltext.available, false)
  assert.match(summary.search.fulltext.reason, /禁用/)
  assert.equal(summary.archive.available, true)
  assert.equal(summary.archive.batchSize, 20)
  assert.deepEqual(summary.delete, {
    available: false,
    reason: '宿主未提供删除会话的公开能力（SessionPersistence 只有 create/open/flush/stat/list，远程会话接口无 delete）',
    hint: '请使用宿主自带的会话管理入口；本页只提供归档',
  })
})

test('sessions: the module exposes no delete method at all', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({
    home,
    services: { sessionQuery: fakeSessionQuery({ records: [] }), workspaceRegistry: fakeWorkspaceRegistry(), agents: fakeAgents({}) },
  })
  const module = createSessionsModule(core)
  const names = Object.keys(module.methods)
  assert.equal(names.includes('sessions.delete'), false)
  assert.deepEqual(names.sort(), ['sessions.archive', 'sessions.detail', 'sessions.list', 'sessions.summary', 'sessions.trace', 'sessions.unarchive'])
  // The summary states the reason instead of pretending the feature works.
  const summary = await module.methods['sessions.summary']()
  assert.equal(summary.delete.available, false)
})

test('sessions.summary: missing host capabilities become unavailable with reasons', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({ home, services: {} })
  const module = createSessionsModule(core)
  const summary = await module.methods['sessions.summary']()
  assert.equal(summary.available, false)
  assert.match(summary.reason, /sessionQuery/)
  assert.equal(summary.counts.total, 0)
  assert.equal(summary.counts.archived, null)
  assert.equal(summary.counts.pinned, null)
  assert.equal(summary.archive.available, false)
  assert.match(summary.archive.reason, /workspaceRegistry/)
  assert.equal(summary.delete.available, false)
})

test('sessions: probe reports FULL, PARTIAL and BLOCKED truthfully', async (t) => {
  const home = await makeTempHome(t)
  const full = createSessionsModule(
    buildCore({
      home,
      services: {
        sessionQuery: fakeSessionQuery({ records: [] }),
        workspaceRegistry: fakeWorkspaceRegistry(),
        agents: fakeAgents({}),
      },
    }),
  )
  assert.deepEqual(full.probe(), { state: 'FULL', detail: '' })

  const partial = createSessionsModule(buildCore({ home, services: { sessionQuery: fakeSessionQuery({ records: [] }) } }))
  const partialState = partial.probe()
  assert.equal(partialState.state, 'PARTIAL')
  assert.match(partialState.detail, /workspaceRegistry/)
  assert.match(partialState.detail, /agents/)

  const blocked = createSessionsModule(buildCore({ home, services: {} }))
  assert.equal(blocked.probe().state, 'BLOCKED')
  assert.match(blocked.probe().detail, /sessionQuery/)
})

/* -------------------------------------------------------------------------- */
/* Client source guards (the page cannot be mounted in node --test)           */
/* -------------------------------------------------------------------------- */

test('client page: no delete entry, no direct fetch/require, archive-only messaging', async () => {
  const page = await readFile(new URL('../src/client/pages/sessions.js', import.meta.url), 'utf8')
  const i18n = await readFile(new URL('../src/client/i18n/sessions.js', import.meta.url), 'utf8')
  assert.equal(page.includes("'sessions.delete'"), false, 'the page must not call a delete method')
  assert.equal(/\bfetch\s*\(/.test(page), false, 'pages must use ACC.api, never fetch')
  assert.equal(/\brequire\s*\(/.test(page), false, 'pages must not require anything')
  assert.equal(page.includes('ACC.registerPage('), true)
  assert.equal(i18n.includes("'sessions.deleteNotice'"), true)
  assert.equal(i18n.includes("'sessions.tabAll'"), true)
  assert.equal(i18n.includes("'sessions.tabArchived'"), true)
})

test('sessions.detail: a log past the scan budget degrades honestly instead of reading it', async (t) => {
  // The cap exists so one huge session cannot block the page for seconds; the
  // response still answers, says what it did not read, and points at the host's
  // own view as the alternative.
  const home = await makeTempHome(t)
  const query = fakeSessionQuery({ records: [record('big', { headerOverrides: { cwd: '/work/big' } })] })
  const core = buildCore({
    home,
    services: {
      sessionQuery: query,
      sessionPersistence: fakePersistence({ big: { sizeBytes: 32 * 1024 * 1024, eventCount: 190000 } }),
      workspaceRegistry: fakeWorkspaceRegistry(),
      agents: fakeAgents({}),
    },
  })
  const module = createSessionsModule(core)
  const detail = await module.methods['sessions.detail']({ sessionId: 'big' })
  assert.equal(detail.available, true)
  assert.equal(detail.session.id, 'big')
  assert.equal(detail.eventScan.available, false)
  assert.match(String(detail.eventScan.reason), /上限/)
  assert.ok(detail.caveats.some((line) => line.includes('日志过大')))
  assert.equal(query.readCalls, 0, 'no full log read happened')
})
