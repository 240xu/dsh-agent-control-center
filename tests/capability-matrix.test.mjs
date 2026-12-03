/**
 * Capability matrix: for each of the nine modules, remove the host services it
 * depends on and assert the `probe()` degradation (state + the capability named
 * in `detail`), then restore the capability and assert the probe recovers.
 *
 * Modules read services through `ctx.get(name)` on every probe, so a capability
 * that was missing at boot must not stay "missing" for the probe itself. The
 * capability table's negative cache is checked separately.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { createCaps } from '../lib/core/caps.js'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import { createRegistry } from '../lib/core/registry.js'
import createAgents from '../lib/modules/a-agents.js'
import createTools from '../lib/modules/b-tools.js'
import createSessions from '../lib/modules/c-sessions.js'
import createUsage from '../lib/modules/d-usage.js'
import createMeta from '../lib/modules/e-meta.js'
import createDiagnostics from '../lib/modules/f-diagnostics.js'
import createTemplates from '../lib/modules/g-templates.js'
import createOverview from '../lib/modules/h-overview.js'
import createRecovery from '../lib/modules/i-recovery.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const MODULES = [
  ['agents', createAgents, '../lib/modules/a-agents.js'],
  ['tools', createTools, '../lib/modules/b-tools.js'],
  ['sessions', createSessions, '../lib/modules/c-sessions.js'],
  ['usage', createUsage, '../lib/modules/d-usage.js'],
  ['meta', createMeta, '../lib/modules/e-meta.js'],
  ['diagnostics', createDiagnostics, '../lib/modules/f-diagnostics.js'],
  ['templates', createTemplates, '../lib/modules/g-templates.js'],
  ['overview', createOverview, '../lib/modules/h-overview.js'],
  ['recovery', createRecovery, '../lib/modules/i-recovery.js'],
]

const EMPTY_STATES = {
  overview: 'FULL',
  agents: 'PARTIAL',
  tools: 'BLOCKED',
  sessions: 'BLOCKED',
  usage: 'BLOCKED',
  meta: 'BLOCKED',
  diagnostics: 'FULL',
  templates: 'FULL',
  recovery: 'BLOCKED',
}

const FULL_STATES = { ...EMPTY_STATES, agents: 'FULL', tools: 'FULL', sessions: 'FULL', usage: 'FULL', meta: 'FULL', recovery: 'PARTIAL' }

/** Host fs provider shape the modules actually consume. */
function fsService() {
  return {
    readText: async () => '',
    writeText: async () => {},
    stat: async () => ({ size: 0, mtimeMs: 0, version: 1 }),
    listDir: async () => [],
    resolve: (candidate) => candidate,
    readBytes: async () => new Uint8Array(),
  }
}

/** A complete session-query provider. */
function sessionQuery(overrides = {}) {
  return {
    listSessions: async () => [],
    readSession: async () => ({ events: [] }),
    listEvents: async () => [],
    readSurface: async () => ({}),
    traceSession: async () => ({}),
    ...overrides,
  }
}

const toolsService = () => ({ definitions: () => [], schemas: () => [] })
const agentsService = () => ({ list: async () => [], get: () => undefined })
const presetsService = () => ({ list: async () => [] })
const workspaceRegistry = (overrides = {}) => ({
  list: async () => [],
  archiveSession: async () => {},
  unarchiveSession: async () => {},
  archivedSessionIds: [],
  ...overrides,
})

/** Every capability the nine modules can consume. */
function hostServices() {
  return {
    fs: fsService(),
    sessionQuery: sessionQuery(),
    tools: toolsService(),
    agents: agentsService(),
    agentPresets: presetsService(),
    workspaceRegistry: workspaceRegistry(),
  }
}

async function freshCore(home, { services = {}, live = false } = {}) {
  const ctx = fakeCtx({ services })
  if (live) ctx.on = () => () => {}
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  return { ctx, core }
}

/** Instantiate one real module against `services` and return its probe plus handles. */
async function probeWith(factory, { home, services = {}, live = false }) {
  const { ctx, core } = await freshCore(home, { services, live })
  const module = factory(core)
  if (typeof module.init === 'function') await module.init()
  return { ctx, core, module, services, probe: await module.probe() }
}

async function probeOf(factory, options) {
  return (await probeWith(factory, options)).probe
}

function assertProbe(probe, state, pattern, label) {
  assert.equal(probe.state, state, `${label}: state`)
  if (pattern === undefined) {
    assert.equal(probe.detail, '', `${label}: FULL carries no detail`)
  } else {
    assert.match(probe.detail, pattern, `${label}: detail names the missing capability`)
  }
}

// ---------------------------------------------------------------------------
// Per-module matrices
// ---------------------------------------------------------------------------

test('matrix/agents: fs first, then a session source, then FULL; removing fs degrades again', async (t) => {
  const home = await makeTempHome(t)
  const services = {}
  const { module } = await probeWith(createAgents, { home, services })
  assertProbe(await module.probe(), 'PARTIAL', /宿主未提供 fs 服务/, 'no services')

  services.fs = fsService()
  assertProbe(await module.probe(), 'PARTIAL', /会话服务/, 'fs only')

  services.sessionQuery = sessionQuery()
  assertProbe(await module.probe(), 'FULL', undefined, 'fs + sessionQuery')

  // A `sessions` service also satisfies the session-source check.
  delete services.sessionQuery
  services.sessions = {}
  assertProbe(await module.probe(), 'FULL', undefined, 'fs + sessions')

  // Removing a capability again must degrade immediately: probes are not cached.
  delete services.fs
  assertProbe(await module.probe(), 'PARTIAL', /fs/, 'fs removed again')
})

test('matrix/tools: BLOCKED without the registry, PARTIAL without session history', async (t) => {
  const home = await makeTempHome(t)
  assertProbe(await probeOf(createTools, { home, services: {} }), 'BLOCKED', /tools 服务/, 'no services')
  assertProbe(
    await probeOf(createTools, { home, services: { tools: { schemas: () => [] } } }),
    'BLOCKED',
    /definitions/,
    'tools without definitions',
  )
  assertProbe(
    await probeOf(createTools, { home, services: { tools: toolsService() } }),
    'PARTIAL',
    /sessionQuery/,
    'tools only',
  )
  assertProbe(
    await probeOf(createTools, { home, services: { tools: toolsService(), sessionQuery: sessionQuery() } }),
    'FULL',
    undefined,
    'tools + sessionQuery',
  )
  // Both listSessions and readSession are required for the history layer.
  assertProbe(
    await probeOf(createTools, {
      home,
      services: { tools: toolsService(), sessionQuery: { listSessions: async () => [] } },
    }),
    'PARTIAL',
    /sessionQuery/,
    'sessionQuery without readSession',
  )
})

test('matrix/sessions: listSessions is the gate, workspaceRegistry and agents add states', async (t) => {
  const home = await makeTempHome(t)
  const services = {}
  const { module } = await probeWith(createSessions, { home, services })
  assertProbe(await module.probe(), 'BLOCKED', /listSessions/, 'no services')

  services.sessionQuery = { listSessions: async () => [] }
  const listOnly = await module.probe()
  assertProbe(listOnly, 'PARTIAL', /workspaceRegistry/, 'listSessions only')
  assert.match(listOnly.detail, /agents/, 'both missing capabilities are named')

  services.workspaceRegistry = workspaceRegistry()
  assertProbe(await module.probe(), 'PARTIAL', /agents（运行中状态）/, 'registry but no agents')

  services.agents = agentsService()
  assertProbe(await module.probe(), 'FULL', undefined, 'complete')

  // The archive-flag getter is part of the contract, not just the list method.
  services.workspaceRegistry = workspaceRegistry({ archivedSessionIds: undefined })
  assertProbe(await module.probe(), 'PARTIAL', /workspaceRegistry/, 'registry without archivedSessionIds')
})

test('matrix/usage: replay provider and live subscription are independent degradations', async (t) => {
  const home = await makeTempHome(t)
  const neither = await probeOf(createUsage, { home, services: {} })
  assertProbe(neither, 'BLOCKED', /sessionQuery/, 'no services')
  assert.match(neither.detail, /session\/event/, 'the live-subscription reason is also reported')

  const replayNoLive = await probeOf(createUsage, { home, services: { sessionQuery: sessionQuery() } })
  assertProbe(replayNoLive, 'PARTIAL', /无法订阅 session\/event/, 'replay without live subscription')

  assertProbe(
    await probeOf(createUsage, { home, services: { sessionQuery: sessionQuery() }, live: true }),
    'FULL',
    undefined,
    'replay + live',
  )

  assertProbe(
    await probeOf(createUsage, { home, live: true, services: { sessionQuery: { listSessions: async () => [] } } }),
    'PARTIAL',
    /readSession/,
    'live without readSession',
  )
  assertProbe(
    await probeOf(createUsage, { home, live: true, services: { sessionQuery: { readSession: async () => ({}) } } }),
    'PARTIAL',
    /listSessions/,
    'live without listSessions',
  )
})

test('matrix/meta: blocks when both live sources are gone, degrades piecewise otherwise', async (t) => {
  const home = await makeTempHome(t)
  assertProbe(await probeOf(createMeta, { home, services: {} }), 'BLOCKED', /agents 与 agentPresets/, 'no services')

  const agentsOnly = await probeOf(createMeta, { home, services: { agents: agentsService() } })
  assertProbe(agentsOnly, 'PARTIAL', /agentPresets\.list/, 'agents only')
  assert.match(agentsOnly.detail, /sessionQuery\.listSessions/)

  const bothLive = await probeOf(createMeta, {
    home,
    services: { agents: agentsService(), agentPresets: presetsService() },
  })
  assertProbe(bothLive, 'PARTIAL', /sessionQuery\.listSessions/, 'both live sources, no sessions')

  assertProbe(
    await probeOf(createMeta, {
      home,
      services: { agents: agentsService(), agentPresets: presetsService(), sessionQuery: sessionQuery() },
    }),
    'FULL',
    undefined,
    'complete',
  )

  // A service present without the method it was taken for is still a degradation.
  assertProbe(
    await probeOf(createMeta, {
      home,
      services: { agents: { get: () => undefined }, agentPresets: presetsService(), sessionQuery: sessionQuery() },
    }),
    'PARTIAL',
    /agents\.list/,
    'agents without list',
  )
})

test('matrix/independent: diagnostics, templates and overview stay FULL with no host capability', async (t) => {
  const home = await makeTempHome(t)
  for (const [id, factory] of [
    ['diagnostics', createDiagnostics],
    ['templates', createTemplates],
    ['overview', createOverview],
  ]) {
    for (const services of [{}, hostServices()]) {
      const probe = await probeOf(factory, { home, services })
      assert.equal(probe.state, 'FULL', `${id}: has no capability dependency`)
      assert.equal(probe.detail, '')
    }
  }
  // Templates still reports real built-in content without any host service.
  const { module } = await probeWith(createTemplates, { home, services: {} })
  const summary = await module.methods['templates.summary']()
  assert.equal(summary.available, true)
  assert.ok(summary.builtin >= 1)
  assert.equal(summary.problem, null)
})

test('matrix/recovery: needs an event body reader and is always PARTIAL when readable', async (t) => {
  const home = await makeTempHome(t)
  assertProbe(await probeOf(createRecovery, { home, services: {} }), 'BLOCKED', /sessionQuery/, 'no services')
  assertProbe(
    await probeOf(createRecovery, { home, services: { sessionQuery: { listSessions: async () => [] } } }),
    'BLOCKED',
    /readSession \/ inspectSession/,
    'listSessions only',
  )
  // inspectSession is an accepted fallback for the body read.
  assertProbe(
    await probeOf(createRecovery, {
      home,
      services: { sessionQuery: { listSessions: async () => [], inspectSession: async () => ({}) } },
    }),
    'PARTIAL',
    /降级读取/,
    'inspectSession fallback',
  )
  // With a body reader the scan is clean; the module stays PARTIAL because either
  // the continuation API is absent or its switch ships off, and the probe says which.
  const full = await probeOf(createRecovery, { home, services: { sessionQuery: sessionQuery() } })
  assertProbe(full, 'PARTIAL', /续跑接口|自动续跑/, 'readSession present')
})

// ---------------------------------------------------------------------------
// Capability table caching rules
// ---------------------------------------------------------------------------

test('caps: negative answers are never cached, positive answers are', async (t) => {
  const home = await makeTempHome(t)
  const services = {}
  const { core } = await freshCore(home, { services })
  const caps = createCaps({ ctx: core.ctx })

  const absent = caps.get('fs')
  assert.equal(absent.present, false)
  assert.deepEqual(absent.methods, [])
  assert.equal(absent.detail, '宿主未提供该服务')

  services.fs = fsService()
  const present = caps.get('fs')
  assert.equal(present.present, true, 'a capability restored after a negative probe must be seen')
  assert.ok(present.methods.includes('readText'))

  // Positive answers are stable by design: removing the service does not flap.
  delete services.fs
  assert.equal(caps.get('fs').present, true, 'positive answers stay cached until invalidate()')
  caps.invalidate()
  assert.equal(caps.get('fs').present, false, 'invalidate() re-probes')
  assert.equal(caps.get('made_up_capability').present, false)
  assert.equal(caps.get('made_up_capability').detail, '未知能力')
})

test('caps: present means at least one usable method, detail names the rest', async (t) => {
  const home = await makeTempHome(t)
  const services = {
    sessionQuery: { listSessions: async () => [] },
    tools: { unrelated() {} },
    systemPrompt: {},
  }
  const { core } = await freshCore(home, { services })
  const caps = createCaps({ ctx: core.ctx })

  const partial = caps.get('sessionQuery')
  assert.equal(partial.present, true, 'one callable method makes the row usable')
  assert.deepEqual(partial.methods, ['listSessions'])
  assert.match(partial.detail, /缺少方法：readSession, listEvents, readSurface, traceSession/)

  const unusable = caps.get('tools')
  assert.equal(unusable.present, false, 'a service without any required method is not present')
  assert.deepEqual(unusable.methods, [])
  // 0.2.3 renamed the tools surface; the detail names the current family it checked.
  assert.match(unusable.detail, /getAll|definitions/)

  // A capability with no required methods is present as soon as the service exists.
  assert.deepEqual(caps.get('systemPrompt').methods, [])
  assert.equal(caps.get('systemPrompt').present, true)
})

test('caps: snapshot covers all 21 rows and missing() agrees with it', async (t) => {
  const home = await makeTempHome(t)
  const services = { fs: fsService() }
  const { core } = await freshCore(home, { services })
  const caps = createCaps({ ctx: core.ctx })

  const snapshot = caps.snapshot()
  assert.equal(Object.keys(snapshot).length, 21)
  for (const [name, value] of Object.entries(snapshot)) {
    assert.equal(typeof value.present, 'boolean', `${name}.present`)
    assert.ok(Array.isArray(value.methods), `${name}.methods`)
    assert.equal(typeof value.detail, 'string', `${name}.detail`)
  }
  assert.equal(snapshot.fs.present, true)
  assert.equal(snapshot.sessionQuery.present, false)
  const absentFromSnapshot = Object.entries(snapshot)
    .filter(([, value]) => !value.present)
    .map(([name]) => name)
    .sort()
  assert.deepEqual(caps.missing().sort(), absentFromSnapshot)
  assert.equal(caps.missing().includes('fs'), false)
})

// ---------------------------------------------------------------------------
// Registry against the real module set
// ---------------------------------------------------------------------------

async function buildRealRegistry(home, { services = {}, live = false } = {}) {
  const { ctx, core } = await freshCore(home, { services, live })
  const registry = createRegistry({ core, log: () => {} })
  core.registry = registry
  registry.begin(
    MODULES.map(([id, , file]) => ({
      id,
      load: () => import(file),
    })),
  )
  await registry.whenReady()
  return { registry, core }
}

function stateMap(entries) {
  return Object.fromEntries(entries.map((entry) => [entry.id, entry.state]))
}

test('matrix/registry: computed states equal the direct probe results for both profiles', async (t) => {
  const home = await makeTempHome(t)
  const empty = await buildRealRegistry(home)
  assert.deepEqual(stateMap(empty.registry.list()), EMPTY_STATES)

  const full = await buildRealRegistry(home, { services: hostServices(), live: true })
  assert.deepEqual(stateMap(full.registry.list()), FULL_STATES)
  // Dispatch follows the same state: an empty-profile BLOCKED row refuses calls.
  assert.equal((await empty.registry.dispatch('sessions.list', {}, {}).catch((error) => error)).status, 501)
  const listed = await full.registry.dispatch('sessions.list', {}, {})
  assert.equal(typeof listed.total, 'number')
  assert.ok(Array.isArray(listed.items))
})

test('matrix/registry: a capability that arrives before refresh upgrades requires-driven PARTIAL to FULL', async (t) => {
  const home = await makeTempHome(t)
  const services = {}
  const { core } = await freshCore(home, { services })
  const registry = createRegistry({ core, log: () => {} })
  registry.begin([
    {
      id: 'late',
      load: async () => ({
        default: () => ({
          id: 'late',
          requires: ['fs'],
          probe: () => ({ state: 'FULL', detail: '' }),
          methods: { 'late.ping': () => 'pong' },
        }),
      }),
    },
  ])
  await registry.whenReady()
  const degraded = registry.list()[0]
  assert.equal(degraded.state, 'PARTIAL')
  // Observed inconsistency (see report): init leaves detail empty for a
  // requires-only downgrade, while refresh() later synthesizes a generic
  // reason. Real modules always explain themselves from their own probe().
  assert.equal(typeof degraded.detail, 'string')
  assert.equal((await registry.dispatch('late.ping', {}, {}).then((value) => value)), 'pong', 'PARTIAL rows stay callable')

  services.fs = fsService()
  const refreshed = (await registry.refresh()).find((entry) => entry.id === 'late')
  assert.equal(refreshed.state, 'FULL', 'refresh() re-applies the recorded FULL probe to the new capability table')
  assert.equal(refreshed.detail, '')
})

test('matrix/registry: a capability arriving after boot un-blocks a module that self-reported BLOCKED', async (t) => {
  const home = await makeTempHome(t)
  const services = {}
  const { core } = await freshCore(home, { services })
  const registry = createRegistry({ core, log: () => {} })
  core.registry = registry
  registry.begin(MODULES.map(([id, , file]) => ({ id, load: () => import(file) })))
  await registry.whenReady()
  assert.equal(registry.list().find((entry) => entry.id === 'sessions').state, 'BLOCKED')

  // Every service the sessions module named in its detail now mounts.
  services.sessionQuery = sessionQuery()
  services.workspaceRegistry = workspaceRegistry()
  services.agents = agentsService()

  const probeState = await registry.get('sessions').module.probe()
  const after = (await registry.refresh()).find((entry) => entry.id === 'sessions')
  const dispatchStatus = await registry.dispatch('sessions.list', {}, {}).then(
    () => 200,
    (error) => error.status,
  )
  // The module itself is healthy again (probe FULL); the registry should follow.
  assert.equal(probeState.state, 'FULL')
  assert.equal(after.state, 'FULL', `refresh kept state=${after.state}, probe says ${probeState.state}, dispatch=${dispatchStatus}`)
  assert.equal(dispatchStatus, 200)
})

test('caps/tools: the 0.2.3 registry surface (getAll + get) is accepted as one family', async (t) => {
  const home = await makeTempHome(t)
  const { core } = await freshCore(home, {
    services: {
      tools: { getAll: () => [], get: () => undefined, names: () => [] },
      sessionQuery: { listSessions: async () => [], readSession: async () => ({ events: [] }) },
    },
  })
  const caps = createCaps({ ctx: core.ctx })
  assert.deepEqual(caps.get('tools'), { present: true, methods: ['getAll', 'get'], detail: '' })
  // The modules that read the registry report FULL against that surface too.
  const { default: createTools } = await import('../lib/modules/b-tools.js')
  core.registry = { list: () => [], dispatch: async () => ({}) }
  const module = createTools(core)
  assert.equal(module.probe().state, 'FULL')
  const list = await module.methods['tools.list']({})
  assert.equal(list.available, true)
})
