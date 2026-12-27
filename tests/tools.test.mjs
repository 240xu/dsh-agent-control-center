/**
 * Module B (tools) contract: registry views produce the three separate status
 * layers, history comes from real `tool/call` + `tool/result` event fields, and
 * every missing capability/incomplete event degrades to an explicit
 * `{available:false, reason}` instead of a fabricated zero. No test may ever
 * see a tool executed.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createToolsModule from '../lib/modules/b-tools.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const NOW = Date.now()
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

/** @param {{ home: string, services?: Record<string, unknown>, siblings?: Record<string, Function> }} options */
function buildCore(options) {
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(options.home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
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

/** A ToolDefinition-shaped object; `execute` records (and fails) any execution. */
function toolDef(name, executed, extra = {}) {
  return {
    name,
    description: `Tool ${name} description`,
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => {
      executed.push(name)
      throw new Error(`tool ${name} must never be executed by the inventory module`)
    },
    ...extra,
  }
}

/**
 * A ToolsService-shaped fake: global view + per-Agent scopes + per-preset lease
 * views, with `executable()` returning undefined for `when`-gated tools.
 */
function fakeToolsService(options) {
  const { global, agentScopes = {}, presetScopes = {}, conditional = new Set(), executed = [] } = options
  const viewFor = (scope) => {
    if (scope === undefined || scope === null) return global
    if (typeof scope === 'object' && typeof scope.preset === 'string') return presetScopes[scope.preset] ?? global
    const extra = typeof scope === 'object' && typeof scope.id === 'string' ? agentScopes[scope.id] : undefined
    if (extra === undefined) return global
    const merged = new Map(global.map((definition) => [definition.name, definition]))
    for (const definition of extra) merged.set(definition.name, definition)
    return [...merged.values()]
  }
  return {
    definitions(scope) {
      return viewFor(scope)
    },
    schemas(scope) {
      return viewFor(scope).map((definition) => ({ name: definition.name, description: definition.description, parameters: definition.parameters }))
    },
    get(name, scope) {
      return viewFor(scope).find((definition) => definition.name === name)
    },
    executable(name, scope) {
      const definition = viewFor(scope).find((candidate) => candidate.name === name)
      if (definition === undefined) return undefined
      return conditional.has(name) ? undefined : definition
    },
  }
}

/** @param {string} id @param {any[]} events @param {{ cwd?: string, throwMessage?: string }} [extra] */
function sessionRecord(id, events, extra = {}) {
  return { id, events, cwd: extra.cwd, throwMessage: extra.throwMessage }
}

/** @param {ReturnType<typeof sessionRecord>[]} sessions */
function fakeSessionQuery(sessions) {
  return {
    listSessions: async () => sessions.map((session) => ({
      header: {
        id: session.id,
        createdAt: NOW - 5000,
        isSeeded: false,
        ...(typeof session.cwd === 'string' ? { cwd: session.cwd } : {}),
      },
      live: false,
      persisted: true,
    })),
    readSession: async (id) => {
      const session = sessions.find((candidate) => candidate.id === id)
      if (session === undefined) throw Object.assign(new Error(`missing session ${id}`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      if (session.throwMessage !== undefined) throw new Error(session.throwMessage)
      return { session: { id }, inheritedEventCount: 0, events: session.events }
    },
    readTitle: async () => undefined,
  }
}

/**
 * A sessionQuery fake that also exposes the observation read path (host
 * 0.2.3+) and counts every access. The events served by both reads are the same
 * objects, so a scan through either path must fold to the same totals.
 * @param {ReturnType<typeof sessionRecord>[]} sessions
 * @param {{ observeThrows?: (id: string) => Error | undefined, exposeReadSession?: boolean }} [options]
 */
function observedSessionQuery(sessions, options = {}) {
  const counters = { listSessions: 0, readSession: 0, observeSession: 0, disposed: 0 }
  const eventsOf = (id) => {
    const session = sessions.find((candidate) => candidate.id === id)
    if (session === undefined) throw Object.assign(new Error(`missing session ${id}`), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
    return session.events
  }
  const service = {
    async listSessions() {
      counters.listSessions += 1
      return sessions.map((session) => ({
        header: { id: session.id, createdAt: NOW - 5000, isSeeded: false },
        live: false,
        persisted: true,
      }))
    },
    async observeSession(id) {
      counters.observeSession += 1
      const failure = options.observeThrows?.(id)
      if (failure !== undefined) throw failure
      return {
        source: 'prepared',
        header: { id },
        events: eventsOf(id),
        [Symbol.dispose]: () => {
          counters.disposed += 1
        },
      }
    },
    ...(options.exposeReadSession === false
      ? {}
      : {
        async readSession(id) {
          counters.readSession += 1
          return { session: { id }, inheritedEventCount: 0, events: eventsOf(id) }
        },
      }),
  }
  return { service, counters }
}

/** @param {number} seq @param {number} time @param {string} callId @param {string} name */
function callEvent(seq, time, callId, name) {
  return { type: 'tool/call', seq, time, data: { turn: 1, step: 1, callId, name, arguments: '{"query":"x"}' } }
}

/**
 * @param {number} seq
 * @param {number} time
 * @param {string} callId
 * @param {{ isError?: boolean, error?: any, text?: string }} [options]
 */
function resultEvent(seq, time, callId, options = {}) {
  const message = { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: options.text ?? (options.isError === true ? 'tool failed' : 'ok') }] }
  if (options.isError === true) message.isError = true
  const data = { turn: 1, step: 1, message }
  if (options.error !== undefined) data.error = options.error
  return { type: 'tool/result', seq, time, data }
}

/**
 * The canonical fixture: global tools, one Agent scope, conditional tool,
 * shadows, successes, failures, an unpaired call and a history-only tool.
 */
function fixture() {
  const executed = []
  const global = [
    toolDef('read', executed),
    toolDef('mcp__srv__search', executed),
    toolDef('broken', executed, { parameters: null, execute: undefined }),
    toolDef('gated', executed),
  ]
  const scopedRead = toolDef('read', executed, { description: 'scoped read (shadows global)' })
  const scopedOnly = toolDef('scoped_only', executed)
  const tools = fakeToolsService({
    global,
    agentScopes: { 'sess-a': [scopedRead, scopedOnly], 'sess-b': [] },
    conditional: new Set(['gated']),
    executed,
  })
  const agents = {
    list: () => [
      { id: 'sess-a', status: 'running', ctx: {}, model: { current: () => ({ provider: 'p', model: 'm' }) } },
      { id: 'sess-b', status: 'idle', ctx: {}, model: { current: () => undefined } },
    ],
  }
  const sessions = [
    sessionRecord('sess-a', [
      callEvent(1, NOW - 2000, 'c1', 'read'),
      resultEvent(2, NOW - 1900, 'c1', { isError: false }),
      callEvent(3, NOW - 1800, 'c2', 'read'),
      resultEvent(4, NOW - 1700, 'c2', { isError: true, error: { name: 'ToolError', code: 'E_TIMEOUT', reason: 'timed out after 30s' } }),
      callEvent(5, NOW - 1600, 'c3', 'scoped_only'),
      callEvent(6, NOW - 1500, 'c4', 'ghost'),
      resultEvent(7, NOW - 1400, 'c4', { isError: true, text: 'boom sk_live_abcdefghijklmnop leaked' }),
    ]),
    sessionRecord('sess-b', [{ type: 'assistant/message', seq: 1, time: NOW - 1000, data: { message: {} } }]),
  ]
  return { executed, tools, agents, sessions }
}

/** @param {ReturnType<typeof buildCore>} core */
function listMethod(core) {
  const module = createToolsModule(core)
  return { module, list: module.methods['tools.list'], detail: module.methods['tools.detail'], summary: module.methods['tools.summary'] }
}

test('tools.list: three status layers, sources, static checks, no execution', async (t) => {
  const home = await makeTempHome(t)
  const data = fixture()
  const core = buildCore({
    home,
    services: {
      tools: data.tools,
      agents: data.agents,
      sessionQuery: fakeSessionQuery(data.sessions),
    },
  })
  const api = listMethod(core)
  const result = await api.list({ agentId: 'sess-a', days: 7 })

  assert.equal(result.available, true)
  assert.equal(result.registry.globalCount, 4)
  assert.equal(result.currentAgent.available, true)
  assert.equal(result.currentAgent.id, 'sess-a')
  assert.equal(result.history.available, true)
  assert.equal(result.history.scannedSessions, 2)
  assert.equal(result.history.sessionsWithEvents, 1)
  assert.equal(result.history.totals.calls, 3)
  assert.equal(result.history.totals.failures, 2)
  assert.equal(result.history.totals.unpaired, 1)
  assert.equal(result.history.failuresWithoutIdentity, 1)
  assert.ok(result.notes.some((note) => note.includes('未做执行探活')))

  const byName = new Map(result.items.map((item) => [item.name, item]))
  const read = byName.get('read')
  assert.equal(read.status.registered, 'yes')
  assert.equal(read.status.visibleToCurrentAgent, 'yes')
  assert.equal(read.status.called, 'yes')
  assert.equal(read.source.kind, 'global')
  assert.equal(read.history.calls, 2)
  assert.equal(read.history.successes, 1)
  assert.equal(read.history.failures, 1)
  assert.equal(read.history.successRate.available, true)
  assert.equal(read.history.successRate.value, 0.5)
  assert.deepEqual(read.checks.shadowedIn, ['sess-a'])
  assert.equal(read.checks.definitionComplete, true)
  assert.deepEqual(read.registeredWhere, ['global', 'agent:sess-a'])

  const mcp = byName.get('mcp__srv__search')
  assert.equal(mcp.source.kind, 'mcp')
  assert.equal(mcp.source.server, 'srv')

  const broken = byName.get('broken')
  assert.equal(broken.checks.definitionComplete, false)
  assert.equal(broken.checks.schemaParsable, false)
  const issueCodes = broken.checks.issues.map((issue) => issue.code)
  assert.ok(issueCodes.includes('parameters_missing'))
  assert.ok(issueCodes.includes('execute_missing'))
  assert.ok(issueCodes.includes('output_render_missing') === false)

  const gated = byName.get('gated')
  const gatedAgent = gated.visibility.agents.find((row) => row.id === 'sess-a')
  assert.equal(gatedAgent.visible, true)
  assert.equal(gatedAgent.conditional, true)
  assert.equal(gated.status.visibleToCurrentAgent, 'yes')

  const scoped = byName.get('scoped_only')
  assert.equal(scoped.source.kind, 'scoped')
  assert.equal(scoped.status.called, 'yes')
  assert.deepEqual(scoped.registeredWhere, ['agent:sess-a'])

  const ghost = byName.get('ghost')
  assert.equal(ghost.status.registered, 'no')
  assert.equal(ghost.status.called, 'yes')
  assert.equal(ghost.registered, false)
  assert.equal(ghost.schema.available, false)
  assert.equal(ghost.source.kind, 'unknown')

  const readForB = read.visibility.agents.find((row) => row.id === 'sess-b')
  assert.equal(readForB.visible, true)

  // No liveness probe: the inventory must never call execute().
  assert.deepEqual(data.executed, [])
})

test('tools.list: window filters calls by tool/call event time', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = [
    sessionRecord('sess-a', [
      callEvent(1, NOW - 10 * DAY, 'old', 'read'),
      resultEvent(2, NOW - 10 * DAY + 100, 'old', { isError: false }),
      callEvent(3, NOW - 1 * DAY, 'new', 'read'),
      resultEvent(4, NOW - 1 * DAY + 100, 'new', { isError: false }),
    ]),
  ]
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [{ id: 'sess-a', status: 'running', ctx: {} }] },
      sessionQuery: fakeSessionQuery(sessions),
    },
  })
  const api = listMethod(core)
  const result = await api.list({ days: 7 })
  const read = result.items.find((item) => item.name === 'read')
  assert.equal(result.history.available, true)
  assert.equal(read.history.calls, 1)
  assert.equal(read.history.successes, 1)
  assert.equal(read.lastCallAt === undefined || read.history.lastCallAt >= NOW - 2 * DAY, true)
})

test('tools.detail: full schema, error clusters, samples, durations, probe note', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = [
    sessionRecord('sess-a', [
      callEvent(1, NOW - 5000, 'a', 'read'),
      resultEvent(2, NOW - 4880, 'a', { isError: false }),
      callEvent(3, NOW - 4000, 'b', 'read'),
      resultEvent(4, NOW - 3800, 'b', { isError: true, error: { name: 'TimeoutError', code: 'E_TIMEOUT', reason: 'timed out' } }),
      callEvent(5, NOW - 3000, 'c', 'read'),
      resultEvent(6, NOW - 2900, 'c', { isError: true, error: { name: 'TimeoutError', code: 'E_TIMEOUT' } }),
      callEvent(7, NOW - 2000, 'd', 'read'),
      resultEvent(8, NOW - 1800, 'd', { isError: true, text: 'permission denied for sk_live_abcdefghijklmnop' }),
    ]),
  ]
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [{ id: 'sess-a', status: 'running', ctx: {} }] },
      sessionQuery: fakeSessionQuery(sessions),
    },
  })
  const api = listMethod(core)
  const detail = await api.detail({ name: 'read', days: 7, samples: 10, clusters: 10 })

  assert.equal(detail.available, true)
  assert.equal(detail.status.registered, 'yes')
  assert.equal(detail.status.visibleToCurrentAgent, 'yes')
  assert.equal(detail.status.called, 'yes')
  assert.equal(detail.probe.executed, false)
  assert.ok(detail.probe.note.includes('execute'))
  assert.equal(detail.definition.available, true)
  assert.equal(detail.definition.schemaParsable, true)
  assert.equal(detail.definition.parameterCount, 1)
  assert.equal(detail.schema.available, true)
  assert.ok(String(detail.schema.parameters.text).includes('"query"'))
  assert.equal(detail.visibility.basis.includes('tools.executable'), true)

  const history = detail.history
  assert.equal(history.available, true)
  assert.equal(history.calls, 4)
  assert.equal(history.successes, 1)
  assert.equal(history.failures, 3)
  assert.equal(history.successRate.value, 0.25)
  assert.equal(history.duration.available, true)
  assert.equal(history.duration.samples, 4)
  assert.equal(history.duration.medianMs, 160)
  assert.equal(history.duration.minMs, 100)
  assert.equal(history.duration.maxMs, 200)
  assert.ok(history.duration.basis.includes('tool/result.time'))

  assert.equal(history.errorClusters.length, 2)
  assert.equal(history.errorClusters[0].key, 'code:E_TIMEOUT')
  assert.equal(history.errorClusters[0].count, 2)
  assert.equal(history.errorClusters[1].kind, 'message')

  assert.equal(history.failureSamples.length, 3)
  assert.equal(history.failureSamples[0].at >= history.failureSamples[1].at, true)
  const serialized = JSON.stringify(detail)
  assert.equal(serialized.includes('sk_live_abcdefghijklmnop'), false, 'failure samples must be redacted')
  assert.equal(serialized.includes('"query":"x"'), false, 'call arguments must not be exposed')
  assert.deepEqual(executed, [])
})

test('tools.detail: uncalled tool has no statistics block (no 0% / 0ms)', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed), toolDef('unused', executed)]
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [{ id: 'sess-a', status: 'running', ctx: {} }] },
      sessionQuery: fakeSessionQuery([sessionRecord('sess-a', [])]),
    },
  })
  const api = listMethod(core)
  const detail = await api.detail({ name: 'unused' })
  assert.equal(detail.status.called, 'no')
  assert.equal(detail.history.available, false)
  assert.ok(detail.history.reason.length > 0)
  assert.equal('successRate' in detail.history, false)
  assert.equal('duration' in detail.history, false)
})

test('tools.list: no call history at all degrades the history block, never 0%', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = [sessionRecord('sess-a', [{ type: 'assistant/message', seq: 1, time: NOW - 1000, data: { message: {} } }])]
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [{ id: 'sess-a', status: 'running', ctx: {} }] },
      sessionQuery: fakeSessionQuery(sessions),
    },
  })
  const api = listMethod(core)
  const result = await api.list({})
  assert.equal(result.history.available, true)
  assert.equal(result.history.empty, true)
  assert.equal(result.history.errorState.available, false)
  assert.ok(result.history.errorState.reason.includes('tool/result'))
  const read = result.items.find((item) => item.name === 'read')
  assert.equal(read.status.called, 'no')
  assert.equal(read.history.available, false)
  assert.equal('successRate' in read.history, false)
  assert.equal('calls' in read.history, false)
  assert.equal(result.history.totals.calls, 0)
})

test('tools.list: missing tools service degrades without throwing', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({ home, services: {} })
  const api = listMethod(core)
  const result = await api.list({})
  assert.equal(result.available, false)
  assert.ok(result.reason.includes('tools'))
  const detail = await api.detail({ name: 'read' })
  assert.equal(detail.available, false)
  const summary = await api.summary({})
  assert.equal(summary.available, false)
  assert.equal(api.module.probe().state, 'BLOCKED')
})

test('tools.list: missing sessionQuery keeps registry layers, history marked unavailable', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const core = buildCore({
    home,
    services: { tools: fakeToolsService({ global, executed }), agents: { list: () => [{ id: 'sess-a', status: 'running', ctx: {} }] } },
  })
  const api = listMethod(core)
  const result = await api.list({})
  assert.equal(result.available, true)
  assert.equal(result.history.available, false)
  assert.ok(result.history.reason.includes('sessionQuery'))
  const read = result.items.find((item) => item.name === 'read')
  assert.equal(read.status.registered, 'yes')
  assert.equal(read.status.visibleToCurrentAgent, 'yes')
  assert.equal(read.status.called, 'unavailable')
  assert.equal(api.module.probe().state, 'PARTIAL')
  assert.deepEqual(executed, [])
})

test('tools.list: one unreadable session is skipped, the rest still count', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = [
    sessionRecord('broken-session', [], { throwMessage: 'corrupt session log' }),
    sessionRecord('good-session', [callEvent(1, NOW - 1000, 'c1', 'read')]),
  ]
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [{ id: 'sess-a', status: 'running', ctx: {} }] },
      sessionQuery: fakeSessionQuery(sessions),
    },
  })
  const api = listMethod(core)
  const result = await api.list({})
  assert.equal(result.history.available, true)
  assert.equal(result.history.scannedSessions, 1)
  assert.equal(result.history.skippedCount, 1)
  assert.equal(result.history.skippedSessions[0].id, 'broken-session')
  assert.ok(result.history.skippedSessions[0].reason.includes('corrupt session log'))
  const read = result.items.find((item) => item.name === 'read')
  assert.equal(read.history.unpaired, 1)
  assert.equal(read.history.successes, 0)
  assert.equal(read.history.failures, 0)
})

test('tools.list: preset views are opt-in and leases are always released', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const presetOnly = toolDef('preset_only', executed)
  const disposed = []
  const tools = fakeToolsService({ global, executed, presetScopes: { p1: [global[0], presetOnly] } })
  const agentPresets = {
    list: async () => [{ id: 'p1' }],
    acquireScope: async (presetId) => ({
      key: { preset: presetId },
      [Symbol.asyncDispose]: async () => {
        disposed.push(presetId)
      },
    }),
  }
  const core = buildCore({ home, services: { tools, agents: { list: () => [] }, agentPresets } })
  const api = listMethod(core)
  const result = await api.list({ includePresets: true })
  assert.deepEqual(disposed, ['p1'])
  const presetTool = result.items.find((item) => item.name === 'preset_only')
  assert.equal(presetTool.status.registered, 'yes')
  assert.equal(presetTool.source.kind, 'scoped')
  assert.deepEqual(presetTool.registeredWhere, ['preset:p1'])
  assert.equal(presetTool.visibility.presets[0].visible, true)
  // No live Agent => the "current Agent" layer must be unknown, not "no".
  assert.equal(presetTool.status.visibleToCurrentAgent, 'unknown')
  assert.equal(result.currentAgent.available, false)
})

test('tools.list: includeHistory=false and ambiguous current Agent', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: {
        list: () => [
          { id: 'sess-a', status: 'running', ctx: {} },
          { id: 'sess-b', status: 'idle', ctx: {} },
        ],
      },
    },
  })
  const api = listMethod(core)
  const result = await api.list({ includeHistory: false })
  assert.equal(result.history.available, false)
  assert.ok(result.history.reason.includes('includeHistory'))
  assert.equal(result.currentAgent.available, false)
  assert.ok(result.currentAgent.reason.includes('2'))
  const read = result.items.find((item) => item.name === 'read')
  assert.equal(read.status.called, 'unavailable')
  assert.equal(read.status.visibleToCurrentAgent, 'unknown')
})

test('tools: parameter validation rejects prototype keys and bad values', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const core = buildCore({
    home,
    services: { tools: fakeToolsService({ global: [toolDef('read', executed)], executed }) },
  })
  const api = listMethod(core)
  const isCode = (code) => (error) => {
    assert.equal(error.code, code)
    return true
  }
  await assert.rejects(api.list(JSON.parse('{"__proto__":{"polluted":true}}')), isCode('bad_request'))
  await assert.rejects(api.list({ days: 0 }), isCode('bad_request'))
  await assert.rejects(api.list({ since: 'not-a-date' }), isCode('bad_request'))
  await assert.rejects(api.list({ since: '2026-01-02T00:00:00Z', until: '2026-01-01T00:00:00Z' }), isCode('bad_request'))
  await assert.rejects(api.detail({}), isCode('bad_request'))
  await assert.rejects(api.detail({ name: 'does-not-exist' }), isCode('not_found'))
})

test('tools.summary: registry counts plus bounded history', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed), toolDef('mcp__srv__search', executed), toolDef('broken', executed, { execute: undefined })]
  const sessions = [
    sessionRecord('sess-a', [
      callEvent(1, NOW - 1000, 'c1', 'read'),
      resultEvent(2, NOW - 900, 'c1', { isError: true, error: { code: 'E_FAIL' } }),
    ]),
  ]
  const core = buildCore({
    home,
    services: { tools: fakeToolsService({ global, executed }), agentPresets: undefined, agents: { list: () => [] }, sessionQuery: fakeSessionQuery(sessions) },
  })
  const api = listMethod(core)
  const summary = await api.summary({ days: 7 })
  assert.equal(summary.available, true)
  assert.equal(summary.registry.globalCount, 3)
  assert.equal(summary.registry.mcpCount, 1)
  assert.ok(summary.registry.definitionIssueCount >= 1)
  assert.equal(summary.history.available, true)
  assert.equal(summary.history.calls, 1)
  assert.equal(summary.history.failures, 1)
  assert.equal(summary.probes.executed, false)
})

test('tools.detail: a scoped-only tool reads its definition from the scoped view', async (t) => {
  const home = await makeTempHome(t)
  // The global registry has one tool; a second one exists only inside an agent
  // view, which is exactly how `when`-gated tools appear.
  const globalTool = { name: 'read', description: 'read a file', parameters: { type: 'object' }, execute() {} }
  const scopedTool = { name: 'bash', description: 'run a command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } }, execute() {} }
  const tools = {
    definitions(scope) {
      if (scope === undefined) return [globalTool]
      return [globalTool, scopedTool]
    },
  }
  const ctx = fakeCtx({
    services: {
      tools,
      agents: { list: async () => [{ id: 'main', status: 'live' }] },
      sessionQuery: { listSessions: async () => ({ sessions: [] }) },
    },
  })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.registry = { list: () => [], dispatch: async () => ({}) }
  const { default: createTools } = await import('../lib/modules/b-tools.js')
  const module = createTools(core)
  const detail = await module.methods['tools.detail']({ name: 'bash' })
  assert.equal(detail.schemaSource, 'scoped', 'a scoped definition is read from the agent view')
  assert.equal(detail.definitionAvailable, true)
  assert.equal(detail.schema.parameters.text.includes('cmd'), true)
  const globalDetail = await module.methods['tools.detail']({ name: 'read' })
  assert.equal(globalDetail.schemaSource, 'global')
})

test('tools.list: a repeated read reuses the history fold instead of rescanning', async (t) => {
  const home = await makeTempHome(t)
  let reads = 0
  const ctx = fakeCtx({
    services: {
      tools: { definitions: () => [{ name: 'read', description: 'read', execute() {} }] },
      sessionQuery: {
        listSessions: async () => [{ header: { id: 'sess-a', createdAt: NOW - 1000, isSeeded: false }, live: false, persisted: true }],
        readSession: async () => {
          reads += 1
          return {
            events: [
              { seq: 1, time: NOW, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: { path: 'a' } } },
              { seq: 2, time: NOW + 1, type: 'tool/result', data: { toolCallId: 'c1', message: { isError: false, content: [{ type: 'text', text: 'ok' }] } } },
            ],
          }
        },
      },
    },
  })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.registry = { list: () => [], dispatch: async () => ({}) }
  const { default: createTools } = await import('../lib/modules/b-tools.js')
  const module = createTools(core)
  const first = await module.methods['tools.list']({})
  const firstReads = reads
  const second = await module.methods['tools.list']({})
  assert.equal(reads, firstReads, 'the second read must not re-scan sessions')
  assert.equal(second.history.totals.calls, first.history.totals.calls)
  // The inventory cache serves the whole response, so the history memo only shows
  // up on a differing request key; both layers must agree on the numbers.
  assert.equal(typeof second.cached, 'boolean')
  // `refresh: true` is the documented way to force a re-read.
  assert.equal(typeof second.history.cached, 'boolean')
  const readsBeforeRefresh = reads
  const listAfterRefresh = await module.methods['tools.list']({ refresh: true })
  assert.equal(reads > readsBeforeRefresh, true, 'refresh must re-read sessions')
  assert.equal(listAfterRefresh.history.cached, false)
})

test('tools.list: the registry view answers without reading sessions at all', async (t) => {
  const home = await makeTempHome(t)
  const global = [toolDef('read', []), toolDef('bash', [])]
  let sessionReads = 0
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed: [] }),
      sessionQuery: {
        listSessions: async () => { throw new Error('the registry view must not list sessions') },
        readSession: async () => { sessionReads += 1; return { events: [] } },
      },
    },
  })
  const api = listMethod(core)
  // The page paints from this call; it must not touch session history.
  const result = await api.list({ includeHistory: false })
  assert.equal(result.available, true)
  assert.equal(sessionReads, 0)
  assert.equal(result.history.available, false)
  assert.deepEqual(result.items.map((item) => item.name).sort(), ['bash', 'read'])
})

test('tools.list: a cold scan observes each session once and a reload observes none', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = [
    sessionRecord('sess-a', [
      callEvent(1, NOW - 2000, 'c1', 'read'),
      resultEvent(2, NOW - 1900, 'c1', { isError: false }),
    ]),
    sessionRecord('sess-b', [
      callEvent(3, NOW - 1800, 'c2', 'read'),
      resultEvent(4, NOW - 1700, 'c2', { isError: true, error: { code: 'E_FAIL' } }),
    ]),
    sessionRecord('sess-c', [{ type: 'assistant/message', seq: 1, time: NOW - 1000, data: { message: {} } }]),
  ]
  const observed = observedSessionQuery(sessions)
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [{ id: 'sess-a', status: 'running', ctx: {} }] },
      sessionQuery: observed.service,
    },
  })
  const api = listMethod(core)
  const result = await api.list({ days: 7 })
  assert.equal(result.history.available, true)
  assert.equal(result.history.scannedSessions, 3)
  assert.equal(result.history.totals.calls, 2)
  assert.equal(result.history.totals.failures, 1)
  // The cold path reads each session exactly once, through the cheap observation
  // surface, and releases every lease it takes.
  assert.equal(observed.counters.listSessions, 1)
  assert.equal(observed.counters.observeSession, 3)
  assert.equal(observed.counters.readSession, 0)
  assert.equal(observed.counters.disposed, 3)

  const again = await api.list({ days: 7 })
  assert.equal(again.cached, true)
  assert.equal(observed.counters.listSessions, 1, 'a cache hit must not list sessions')
  assert.equal(observed.counters.observeSession, 3, 'a cache hit must not observe sessions')
})

test('tools.list: the scan bound caps observations at maxSessions and reports truncation', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = Array.from({ length: 6 }, (_, index) => {
    const base = NOW - (index + 1) * 60_000
    return sessionRecord(`sess-${index}`, [
      callEvent(1, base, `call-${index}`, 'read'),
      resultEvent(2, base + 10, `call-${index}`, { isError: false }),
    ])
  })
  const observed = observedSessionQuery(sessions)
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [] },
      sessionQuery: observed.service,
    },
  })
  const api = listMethod(core)
  const result = await api.list({ maxSessions: 2 })
  assert.equal(observed.counters.observeSession, 2, 'the scan may not read past maxSessions')
  assert.equal(result.history.scannedSessions, 2)
  assert.equal(result.history.truncated, true)
  assert.ok(result.history.truncationReason.includes('2'))
  assert.equal(result.history.skippedCount, 4)
})

test('tools.list: an unreadable observed session is skipped, the rest still count', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = [
    sessionRecord('bad-session', []),
    sessionRecord('good-session', [
      callEvent(1, NOW - 1000, 'c1', 'read'),
      resultEvent(2, NOW - 900, 'c1', { isError: false }),
    ]),
  ]
  const observed = observedSessionQuery(sessions, {
    observeThrows: (id) => (id === 'bad-session' ? new Error('corrupt observed log') : undefined),
  })
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [{ id: 'sess-a', status: 'running', ctx: {} }] },
      sessionQuery: observed.service,
    },
  })
  const api = listMethod(core)
  const result = await api.list({})
  assert.equal(result.history.available, true)
  assert.equal(result.history.scannedSessions, 1)
  assert.equal(result.history.skippedCount, 1)
  assert.equal(result.history.skippedSessions[0].id, 'bad-session')
  assert.ok(result.history.skippedSessions[0].reason.includes('corrupt observed log'))
  assert.equal(result.history.totals.calls, 1)
})

test('tools.list: a host that rejects the observation options falls back to readSession', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = [
    sessionRecord('sess-a', [
      callEvent(1, NOW - 1000, 'c1', 'read'),
      resultEvent(2, NOW - 900, 'c1', { isError: false }),
    ]),
    sessionRecord('sess-b', [
      callEvent(3, NOW - 800, 'c2', 'read'),
      resultEvent(4, NOW - 700, 'c2', { isError: true }),
    ]),
  ]
  const observed = observedSessionQuery(sessions, {
    observeThrows: () => new TypeError('unknown observation option'),
  })
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [] },
      sessionQuery: observed.service,
    },
  })
  const api = listMethod(core)
  const result = await api.list({})
  assert.equal(result.history.available, true)
  assert.equal(result.history.totals.calls, 2)
  // A rejected observation falls back to readSession; the batch is at most two
  // reads wide, and one rejected probe disables the path for later scans.
  assert.ok(observed.counters.observeSession <= 2)
  assert.equal(observed.counters.readSession, 2)
  const probed = observed.counters.observeSession
  const refreshed = await api.list({ refresh: true })
  assert.equal(refreshed.history.cached, false)
  assert.equal(observed.counters.observeSession, probed, 'the disabled path must not be probed again')
  assert.equal(observed.counters.readSession, 4)
})

test('tools: an observation-only host still serves history and probes FULL', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = [
    sessionRecord('sess-a', [
      callEvent(1, NOW - 1000, 'c1', 'read'),
      resultEvent(2, NOW - 900, 'c1', { isError: false }),
    ]),
  ]
  const observed = observedSessionQuery(sessions, { exposeReadSession: false })
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [] },
      sessionQuery: observed.service,
    },
  })
  const api = listMethod(core)
  assert.equal(api.module.probe().state, 'FULL')
  const result = await api.list({})
  assert.equal(result.history.available, true)
  assert.equal(result.history.totals.calls, 1)
  assert.equal(observed.counters.readSession, 0)
})

test('tools.list: the observation read folds to exactly the same history block as readSession', async (t) => {
  const home = await makeTempHome(t)
  const sessions = [
    sessionRecord('sess-a', [
      callEvent(1, NOW - 2000, 'c1', 'read'),
      resultEvent(2, NOW - 1900, 'c1', { isError: false }),
      callEvent(3, NOW - 1800, 'c2', 'read'),
      resultEvent(4, NOW - 1700, 'c2', { isError: true, error: { code: 'E_FAIL' } }),
      callEvent(5, NOW - 1600, 'c3', 'ghost'),
    ]),
    sessionRecord('sess-b', [
      callEvent(6, NOW - 1500, 'c4', 'bash'),
      resultEvent(7, NOW - 1400, 'c4', { isError: true, text: 'permission denied' }),
    ]),
  ]
  const since = new Date(NOW - 7 * DAY).toISOString()
  const until = new Date(NOW + 60_000).toISOString()

  /** @param {Record<string, unknown>} sessionQuery */
  async function historyFor(sessionQuery) {
    const core = buildCore({
      home,
      services: {
        tools: fakeToolsService({ global: [toolDef('read', []), toolDef('bash', [])], executed: [] }),
        agents: { list: () => [] },
        sessionQuery,
      },
    })
    const { list } = listMethod(core)
    const result = await list({ since, until })
    return result.history
  }

  const observed = await historyFor(observedSessionQuery(sessions, { exposeReadSession: false }).service)
  const legacy = await historyFor(fakeSessionQuery(sessions))
  assert.equal(observed.available, true)
  assert.deepEqual(observed, legacy, 'both read paths must produce the same history block')
  assert.equal(observed.cached, false)
  assert.equal(observed.totals.calls, 3)
  assert.equal(observed.totals.failures, 2)
  assert.equal(observed.totals.unpaired, 1)
})

test('tools.list: a slow session observation is skipped instead of hanging past the history budget', async (t) => {
  const home = await makeTempHome(t)
  const executed = []
  const global = [toolDef('read', executed)]
  const sessions = [
    sessionRecord('slow-session', []),
    sessionRecord('fast-session', [
      callEvent(1, NOW - 1000, 'c1', 'read'),
      resultEvent(2, NOW - 900, 'c1', { isError: false }),
    ]),
  ]
  const base = observedSessionQuery(sessions)
  const service = {
    listSessions: () => base.service.listSessions(),
    observeSession: (id) => (id === 'slow-session' ? new Promise(() => {}) : base.service.observeSession(id)),
    readSession: (id) => base.service.readSession(id),
  }
  const core = buildCore({
    home,
    services: {
      tools: fakeToolsService({ global, executed }),
      agents: { list: () => [] },
      sessionQuery: service,
    },
  })
  const api = listMethod(core)
  const started = Date.now()
  const result = await api.list({ days: 7, includeHistory: true, maxSessions: 5, timeBudgetMs: 300, refresh: true })
  assert.equal(result.available, true)
  assert.ok(Date.now() - started < 3000, 'the scan must stay near the history budget')
  assert.equal(result.history.scannedSessions, 1)
  assert.equal(result.history.skippedCount, 1)
  assert.equal(result.history.truncated, true)
  assert.equal(result.history.totals.calls, 1)
})
