/**
 * Cross-module contract tests: every real module's `probe()` result, registry
 * registration and dispatch rules, the `/health` aggregate, and the
 * `{ok,value}` / `{ok:false,error}` envelope observed through the real plugin
 * entry (not a stub dispatcher).
 *
 * Product-claimed codes are checked against the implementation: this codebase
 * answers an unknown method with `not_found`/404 and a BLOCKED module with
 * `not_supported`/501 (docs/01-CONTRACT.md §2.2 lists the same mapping).
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { test } from 'node:test'
import { ApiError, codeForStatus, toApiError } from '../lib/core/errors.js'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import { createHttp } from '../lib/core/http.js'
import { createRegistry } from '../lib/core/registry.js'
import { apply as applyPlugin, HTTP_PREFIX, VERSION, HOST_WRITE_METHODS, assertWriteAllowed } from '../index.js'
import createAgents from '../lib/modules/a-agents.js'
import createTools from '../lib/modules/b-tools.js'
import createSessions from '../lib/modules/c-sessions.js'
import createUsage from '../lib/modules/d-usage.js'
import createMeta from '../lib/modules/e-meta.js'
import createDiagnostics from '../lib/modules/f-diagnostics.js'
import createTemplates from '../lib/modules/g-templates.js'
import createOverview from '../lib/modules/h-overview.js'
import createInstruction from '../lib/modules/j-instruction.js'
import createWorkspace from '../lib/modules/k-workspace.js'
import createHealth from '../lib/modules/l-health.js'
import createQuota from '../lib/modules/m-quota.js'
import createRemote from '../lib/modules/n-remote.js'
import createTemperature from '../lib/modules/o-temperature.js'
import createTimezone from '../lib/modules/p-timezone.js'
import createPrefs from '../lib/modules/q-prefs.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

/** Module id → factory + file, in registry order. */
const MODULES = [
  ['overview', createOverview, '../lib/modules/h-overview.js'],
  ['agents', createAgents, '../lib/modules/a-agents.js'],
  ['tools', createTools, '../lib/modules/b-tools.js'],
  ['sessions', createSessions, '../lib/modules/c-sessions.js'],
  ['usage', createUsage, '../lib/modules/d-usage.js'],
  ['meta', createMeta, '../lib/modules/e-meta.js'],
  ['diagnostics', createDiagnostics, '../lib/modules/f-diagnostics.js'],
  ['templates', createTemplates, '../lib/modules/g-templates.js'],
  ['instruction', createInstruction, '../lib/modules/j-instruction.js'],
  ['workspace', createWorkspace, '../lib/modules/k-workspace.js'],
  ['health', createHealth, '../lib/modules/l-health.js'],
  ['quota', createQuota, '../lib/modules/m-quota.js'],
  ['remote', createRemote, '../lib/modules/n-remote.js'],
  ['temperature', createTemperature, '../lib/modules/o-temperature.js'],
  ['timezone', createTimezone, '../lib/modules/p-timezone.js'],
  ['prefs', createPrefs, '../lib/modules/q-prefs.js'],
]

/** Ids in manifest order (what index.js registers). */
const MANIFEST_IDS = ['agents', 'tools', 'sessions', 'usage', 'meta', 'diagnostics', 'templates', 'overview', 'instruction', 'workspace', 'health', 'quota', 'remote', 'temperature', 'timezone', 'prefs']

/** Registry output order after `order` sorting (ties keep manifest order). */
const ORDERED_IDS = ['overview', 'agents', 'tools', 'workspace', 'sessions', 'instruction', 'temperature', 'timezone', 'usage', 'meta', 'quota', 'diagnostics', 'health', 'templates', 'remote', 'prefs']

const EMPTY_STATES = {
  overview: 'FULL',
  quota: 'FULL',
  agents: 'PARTIAL',
  tools: 'BLOCKED',
  sessions: 'BLOCKED',
  usage: 'BLOCKED',
  meta: 'BLOCKED',
  diagnostics: 'FULL',
  templates: 'FULL',
  instruction: 'BLOCKED',
  workspace: 'BLOCKED',
  health: 'FULL',
  remote: 'FULL',
  temperature: 'FULL',
  timezone: 'FULL',
  prefs: 'FULL',
}

const FULL_STATES = {
  overview: 'FULL',
  quota: 'FULL',
  agents: 'FULL',
  tools: 'FULL',
  sessions: 'FULL',
  usage: 'FULL',
  meta: 'FULL',
  diagnostics: 'FULL',
  templates: 'FULL',
  instruction: 'FULL',
  workspace: 'FULL',
  health: 'FULL',
  remote: 'FULL',
  temperature: 'FULL',
  timezone: 'FULL',
  prefs: 'FULL',
}

const ALLOWED_STATES = new Set(['FULL', 'PARTIAL', 'BLOCKED'])

/** Real-shaped fake host services sufficient for every probe to reach FULL. */
function fullServices() {
  const fs = {
    readText: async () => '',
    writeText: async () => {},
    resolve: async (value) => ({ path: value }),
    listDir: async () => [],
    readBytes: async () => new Uint8Array(0),
    stat: async () => ({ size: 0, mtimeMs: 0, version: 1 }),
    listDir: async () => [],
    resolve: (candidate) => candidate,
    readBytes: async () => new Uint8Array(),
  }
  return {
    fs,
    sessionQuery: {
      listSessions: async () => [],
      readSession: async () => ({ events: [] }),
      listEvents: async () => [],
      readSurface: async () => ({}),
      traceSession: async () => ({}),
    },
    tools: { definitions: () => [], schemas: () => [] },
    agents: { list: async () => [], get: () => undefined },
    agentPresets: { list: async () => [] },
    workspaceRegistry: {
      list: async () => [],
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      archivedSessionIds: [],
    },
  }
}

/**
 * Instantiate one real module against a mutable fake context.
 * Mutating `services` afterwards changes what the module sees, which is how the
 * capability-restoration cases are expressed.
 */
async function probeWith(factory, { home, services = {}, live = false }) {
  const ctx = fakeCtx({ services })
  if (live) ctx.on = () => () => {}
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  const module = factory(core)
  if (typeof module.init === 'function') await module.init()
  const probe = await module.probe()
  return { ctx, core, module, probe, services }
}

/** Build a core whose `ctx` never exposes a service. */
async function emptyCore(home) {
  const ctx = fakeCtx({ services: {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  return core
}

function startServer(t, handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((done) => server.close(done)))
      resolve({ base: `http://127.0.0.1:${server.address().port}`, server })
    })
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Boot the real plugin row against a fake context, mount the registered route,
 * and expose the captured route list.
 */
async function startPlugin(t, { services = {}, live = false, config = {} } = {}) {
  const home = await makeTempHome(t)
  const registered = []
  const webServer = {
    register(route) {
      registered.push(route)
      return () => {}
    },
  }
  const ctx = fakeCtx({ services: { webServer, ...services } })
  if (live) ctx.on = () => () => {}
  applyPlugin(ctx, testConfig({ storageDir: path.join(home, 'acc'), ...config }))
  const route = registered[0]
  const mounted = route === undefined ? undefined : await startServer(t, route.handler)
  return { home, ctx, registered, route, base: mounted?.base }
}

/** Wait until every module finished initialising, then return the settled health. */
async function settledHealth(base) {
  const url = `${base}${HTTP_PREFIX}/health`
  for (let attempt = 0; attempt < 1500; attempt += 1) {
    const value = (await (await fetch(url)).json()).value
    const settled =
      value.modules.length === MANIFEST_IDS.length &&
      value.modules.every((entry) => entry.state !== 'UNKNOWN' && entry.methods.length > 0)
    if (settled) {
      await sleep(120)
      return (await (await fetch(url)).json()).value
    }
    await sleep(10)
  }
  throw new Error('plugin did not finish module initialisation in 15s')
}

async function postJson(base, body) {
  const response = await fetch(`${base}${HTTP_PREFIX}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}

function stateMap(entries) {
  return Object.fromEntries(entries.map((entry) => [entry.id, entry.state]))
}

// ---------------------------------------------------------------------------
// probe() contract
// ---------------------------------------------------------------------------

test('probe: every module emits an allowed state and a string detail, for empty and full capabilities', async (t) => {
  const home = await makeTempHome(t)
  for (const [profile, makeServices, live, expected] of [
    ['empty', () => ({}), false, EMPTY_STATES],
    ['full', () => fullServices(), true, FULL_STATES],
  ]) {
    const actual = {}
    for (const [id, factory] of MODULES) {
      const { probe } = await probeWith(factory, { home, services: makeServices(), live })
      assert.ok(ALLOWED_STATES.has(probe.state), `${profile}/${id}: state ${probe.state} is not one of FULL|PARTIAL|BLOCKED`)
      assert.equal(typeof probe.detail, 'string', `${profile}/${id}: detail must be a string`)
      if (probe.state === 'FULL') assert.equal(probe.detail, '', `${profile}/${id}: FULL must not carry a detail`)
      else assert.ok(probe.detail.length > 0, `${profile}/${id}: ${probe.state} must explain itself`)
      actual[id] = probe.state
    }
    assert.deepEqual(actual, expected, `${profile} capability profile state map`)
  }
})

test('probe: a degraded detail names the missing capability', async (t) => {
  const home = await makeTempHome(t)
  const cases = [
    ['agents', createAgents, /fs/],
    ['tools', createTools, /tools/],
    ['sessions', createSessions, /sessionQuery\.listSessions/],
    ['usage', createUsage, /sessionQuery/],
    ['meta', createMeta, /agents.*agentPresets/],
  ]
  for (const [id, factory, pattern] of cases) {
    const { probe } = await probeWith(factory, { home, services: {} })
    assert.notEqual(probe.state, 'FULL', `${id}: must degrade without host services`)
    assert.match(probe.detail, pattern, `${id}: detail must name what is missing`)
  }
  // Independent modules stay honest about having no capability dependency.
  for (const [id, factory] of [['diagnostics', createDiagnostics], ['templates', createTemplates], ['overview', createOverview]]) {
    const { probe } = await probeWith(factory, { home, services: {} })
    assert.equal(probe.state, 'FULL', `${id}: has no capability dependency and must stay FULL`)
    assert.equal(probe.detail, '')
  }
})

test('probe: repeated calls are pure and never throw', async (t) => {
  const home = await makeTempHome(t)
  for (const makeServices of [() => ({}), () => fullServices()]) {
    for (const [id, factory] of MODULES) {
      const { module, probe } = await probeWith(factory, { home, services: makeServices(), live: true })
      const again = await module.probe()
      assert.deepEqual(again, probe, `${id}: probe must be idempotent`)
    }
  }
})

// ---------------------------------------------------------------------------
// Registry registration contract
// ---------------------------------------------------------------------------

test('registry: the real manifest loads every module with ordered, namespaced methods', async (t) => {
  const home = await makeTempHome(t)
  const core = await emptyCore(home)
  const registry = createRegistry({ core, log: () => {} })
  core.registry = registry
  registry.begin(
    MODULES.map(([id, , file]) => ({
      id,
      load: () => import(file),
    })),
  )
  await registry.whenReady()
  const entries = registry.list()

  assert.deepEqual(entries.map((entry) => entry.id), ORDERED_IDS)
  assert.deepEqual(
    entries.map((entry) => entry.order),
    [10, 20, 20, 20, 30, 40, 45, 46, 50, 50, 55, 70, 75, 80, 85, 90],
  )
  for (const entry of entries) {
    assert.equal(entry.titleKey, `nav.${entry.id}`, `${entry.id}: title key`)
    assert.ok(Array.isArray(entry.methods))
    assert.ok(entry.methods.length > 0, `${entry.id}: must register methods`)
    for (const method of entry.methods) {
      assert.ok(method.startsWith(`${entry.id}.`), `${entry.id}: method ${method} must be namespaced`)
    }
  }

  const all = entries.flatMap((entry) => entry.methods)
  assert.equal(new Set(all).size, all.length, 'method names must be globally unique')

  // Authoring rule: every module exposes <id>.summary (overview's page method is overview.summary).
  for (const entry of entries) {
    const summary = `${entry.id}.summary`
    assert.ok(all.includes(summary), `${entry.id} must expose ${summary}`)
  }

  // Named read paths the client depends on, and the one API the host does not have.
  for (const required of [
    'agents.list',
    'agents.read',
    'agents.save',
    'tools.list',
    'sessions.list',
    'sessions.detail',
    'sessions.trace',
    'sessions.archive',
    'sessions.unarchive',
    'usage.overview',
    'meta.agents',
    'diagnostics.run',
    'templates.list',
    'overview.summary',
  ]) {
    assert.ok(all.includes(required), `missing required method ${required}`)
  }
  assert.equal(all.includes('sessions.delete'), false, 'the host has no public session delete API')
  assert.equal(all.some((method) => method.startsWith('sessions.delete')), false)
})

test('registry: an unregistered method is a 404 not_found', async (t) => {
  const home = await makeTempHome(t)
  const core = await emptyCore(home)
  const registry = createRegistry({ core, log: () => {} })
  registry.begin([{ id: 'alpha', load: async () => ({ default: () => ({ id: 'alpha', requires: [], methods: { 'alpha.ping': () => 'pong' } }) }) }])
  await registry.whenReady()

  const unknown = await registry.dispatch('alpha.nope', {}, {}).then(
    () => assert.fail('unknown method must reject'),
    (error) => error,
  )
  assert.ok(unknown instanceof ApiError, 'dispatch must reject with ApiError')
  assert.equal(unknown.code, 'not_found')
  assert.equal(unknown.status, 404)
  assert.match(unknown.message, /alpha\.nope/)

  // A name that merely looks like a module method is equally unknown.
  const looksReal = await registry.dispatch('sessions.nope', {}, {}).then(
    () => assert.fail('must reject'),
    (error) => error,
  )
  assert.equal(looksReal.status, 404)
})

test('registry: a BLOCKED module keeps its methods registered but refuses them with not_supported/501', async (t) => {
  const home = await makeTempHome(t)
  const core = await emptyCore(home)
  const registry = createRegistry({ core, log: () => {} })
  core.registry = registry
  registry.begin(
    MODULES.map(([id, , file]) => ({
      id,
      load: () => import(file),
    })),
  )
  await registry.whenReady()
  const states = stateMap(registry.list())
  assert.equal(states.sessions, 'BLOCKED')

  const blocked = await registry.dispatch('sessions.list', {}, {}).then(
    () => assert.fail('blocked module must reject'),
    (error) => error,
  )
  assert.equal(blocked.status, 501)
  assert.equal(blocked.code, 'not_supported')
  assert.match(blocked.message, /sessions/)
  assert.equal(blocked.hint, '宿主未提供 sessionQuery.listSessions')

  // Same envelope status for every blocked module, and healthy modules still work.
  assert.equal((await registry.dispatch('usage.summary', {}, {}).catch((error) => error)).status, 501)
  assert.deepEqual(await registry.dispatch('overview.summary.short', {}, {}), { blocked: 6, partial: 1, total: 16 })
})

test('registry: malformed modules are isolated and explained instead of breaking activation', async (t) => {
  const home = await makeTempHome(t)
  const core = await emptyCore(home)
  const logs = []
  const registry = createRegistry({ core, log: (message) => logs.push(message) })
  registry.begin([
    {
      id: 'bad',
      load: async () => ({
        default: () => ({
          id: 'bad',
          requires: [],
          methods: { 'wrong.name': () => 1, 'bad.ok': () => 2, 'bad.notfn': 5 },
        }),
      }),
    },
    {
      id: 'boom',
      load: async () => ({
        default: () => ({
          id: 'boom',
          requires: [],
          async init() {
            throw new Error('x'.repeat(400))
          },
          methods: { 'boom.anything': () => 1 },
        }),
      }),
    },
    { id: 'noDefault', load: async () => ({}) },
    {
      id: 'importFailed',
      load: async () => {
        throw new Error('module file not found')
      },
    },
  ])
  await registry.whenReady()
  const entries = new Map(registry.list().map((entry) => [entry.id, entry]))

  assert.equal(entries.get('bad').state, 'BLOCKED')
  assert.match(entries.get('bad').detail, /未按模块前缀命名/)
  assert.deepEqual(entries.get('bad').methods, ['bad.ok'], 'well-named sibling methods stay registered')
  assert.equal(logs.some((line) => line.includes('bad.notfn')), true, 'non-function values must be logged')

  assert.equal(entries.get('boom').state, 'BLOCKED')
  assert.equal(entries.get('boom').detail.length, 240, 'init failure detail is bounded to 240 chars')
  assert.equal(entries.get('noDefault').state, 'BLOCKED')
  assert.equal(entries.get('noDefault').detail, '模块未导出 createModule')
  assert.equal(entries.get('importFailed').state, 'BLOCKED')
  assert.match(entries.get('importFailed').detail, /^导入失败：/)

  // The blocked method is refused with 501; the never-registered one is a 404.
  assert.equal((await registry.dispatch('bad.ok', {}, {}).catch((error) => error)).status, 501)
  assert.equal((await registry.dispatch('wrong.name', {}, {}).catch((error) => error)).status, 404)
})

test('registry: placeholder rows stay UNKNOWN and dispatch waits for readiness', async (t) => {
  const home = await makeTempHome(t)
  const core = await emptyCore(home)
  const registry = createRegistry({ core, log: () => {} })
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  registry.begin([
    {
      id: 'late',
      load: async () => {
        await gate
        return {
          default: () => ({
            id: 'late',
            requires: [],
            probe: () => ({ state: 'FULL', detail: '' }),
            methods: { 'late.ping': (params) => ({ echo: params.value }) },
          }),
        }
      },
    },
  ])
  const before = registry.list()
  assert.equal(before.length, 1)
  assert.equal(before[0].state, 'UNKNOWN')
  assert.equal(before[0].detail, '模块尚未加载')

  const pending = registry.dispatch('late.ping', { value: 7 }, {})
  release()
  assert.deepEqual(await pending, { echo: 7 }, 'dispatch must await module readiness')
  assert.equal(registry.list()[0].state, 'FULL')
})

test('registry: refresh() derives a state before probe() has run for an in-flight module', async (t) => {
  const home = await makeTempHome(t)
  const core = await emptyCore(home)
  const registry = createRegistry({ core, log: () => {} })
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  registry.begin([
    {
      id: 'slow',
      load: async () => ({
        default: () => ({
          id: 'slow',
          requires: ['fs'],
          async init() {
            await gate
          },
          probe: () => ({ state: 'BLOCKED', detail: '宿主服务确实不可用' }),
          methods: { 'slow.ping': () => 'pong' },
        }),
      }),
    },
  ])
  // Registration finished but init is still gated, so no probe result exists.
  // Poll for the record instead of sleeping: a fixed delay is flaky under load.
  for (let attempt = 0; attempt < 200 && registry.get('slow')?.module === undefined; attempt += 1) await sleep(5)
  assert.notEqual(registry.get('slow')?.module, undefined, 'the module is attached before init finishes')
  const midInit = (await registry.refresh())[0]
  assert.equal(midInit.state, 'PARTIAL', 'refresh falls back to requires-only state before probe')
  assert.match(midInit.detail, /缺少能力：fs/)

  release()
  await registry.whenReady()
  const settled = registry.list()[0]
  assert.equal(settled.state, 'BLOCKED')
  assert.equal(settled.detail, '宿主服务确实不可用')
})

// ---------------------------------------------------------------------------
// /health aggregate through the real plugin
// ---------------------------------------------------------------------------

test('health: aggregate exposes version, storage, 21 capabilities and fourteen modules', async (t) => {
  const harness = await startPlugin(t, { services: fullServices(), live: true })
  const health = await settledHealth(harness.base)

  assert.equal(health.version, VERSION)
  assert.equal(health.prefix, HTTP_PREFIX)
  assert.equal(typeof health.startedAt, 'string')
  assert.equal(new Date(health.startedAt).toISOString(), health.startedAt)
  assert.equal(health.storageRoot, path.join(harness.home, 'acc'))
  // The documented config fields are echoed; future additions must stay additive.
  assert.equal(typeof health.config, 'object')
  for (const [key, value] of Object.entries({
    exposeDelete: false,
    maxBackups: 3,
    usageRetentionDays: 30,
    aiAnalysisEnabled: false,
  })) {
    assert.equal(health.config[key], value, `health.config.${key}`)
  }

  const capabilityNames = Object.keys(health.capabilities)
  assert.equal(capabilityNames.length, 21)
  for (const [name, capability] of Object.entries(health.capabilities)) {
    assert.equal(typeof capability.present, 'boolean', `${name}.present`)
    assert.ok(Array.isArray(capability.methods), `${name}.methods`)
    assert.equal(typeof capability.detail, 'string', `${name}.detail`)
    if (capability.present) assert.ok(capability.methods.length > 0, `${name}: present must expose methods`)
  }
  for (const name of ['fs', 'sessionQuery', 'tools', 'agents', 'agentPresets', 'workspaceRegistry', 'webServer']) {
    assert.equal(health.capabilities[name].present, true, `${name} must be reported present`)
  }

  assert.equal(health.modules.length, MANIFEST_IDS.length)
  assert.deepEqual(stateMap(health.modules), FULL_STATES)
  const sessionsModule = health.modules.find((entry) => entry.id === 'sessions')
  assert.equal(sessionsModule.titleKey, 'nav.sessions')
  assert.equal(typeof sessionsModule.detail, 'string')
  assert.ok(sessionsModule.methods.includes('sessions.list'))
  assert.equal(sessionsModule.order, 30)

  // A second read is stable: health is a pure aggregate, not a counter.
  const again = await settledHealth(harness.base)
  assert.deepEqual(again.modules, health.modules)
})

test('health: missing host capabilities are reported with reasons instead of hidden', async (t) => {
  const harness = await startPlugin(t, {})
  const health = await settledHealth(harness.base)
  assert.deepEqual(stateMap(health.modules), EMPTY_STATES)

  assert.equal(health.capabilities.webServer.present, true, 'the route itself needs webServer')
  for (const name of ['fs', 'sessionQuery', 'tools', 'agents', 'agentPresets']) {
    const capability = health.capabilities[name]
    assert.equal(capability.present, false, `${name} is absent in this harness`)
    assert.ok(capability.detail.length > 0, `${name}: absent capability must explain itself`)
  }
  const details = Object.fromEntries(health.modules.map((entry) => [entry.id, entry.detail]))
  assert.match(details.sessions, /sessionQuery\.listSessions/)
  assert.match(details.tools, /tools/)
  assert.match(details.usage, /sessionQuery/)
  assert.match(details.agents, /fs/)
  assert.equal(details.diagnostics, '')
  assert.equal(details.overview, '')
})

// ---------------------------------------------------------------------------
// API envelope through the real plugin
// ---------------------------------------------------------------------------

test('api envelope: successful methods answer {ok:true,value} with real module data', async (t) => {
  const harness = await startPlugin(t, {})
  const response = await fetch(`${harness.base}${HTTP_PREFIX}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'overview.summary.short' }),
  })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^application\/json; charset=utf-8$/)
  const body = await response.json()
  assert.deepEqual(Object.keys(body), ['ok', 'value'])
  assert.equal(body.ok, true)
  assert.deepEqual(body.value, { blocked: 6, partial: 1, total: 16 })

  const templates = await postJson(harness.base, { method: 'templates.list', params: {} })
  assert.equal(templates.status, 200)
  assert.equal(templates.json.ok, true)
  assert.ok(Array.isArray(templates.json.value.items))
  assert.ok(templates.json.value.total >= 1)
  assert.equal(templates.json.value.items.length, templates.json.value.total)
  assert.equal(templates.json.value.truncated, false)
  assert.ok(Array.isArray(templates.json.value.categories))
})

test('api envelope: failures answer {ok:false,error} only, with no value or stack trace', async (t) => {
  const harness = await startPlugin(t, {})

  const unknown = await postJson(harness.base, { method: 'agents.nope' })
  assert.equal(unknown.status, 404)
  assert.deepEqual(Object.keys(unknown.json), ['ok', 'error'])
  assert.equal(unknown.json.ok, false)
  assert.equal(unknown.json.error.code, 'not_found')
  assert.match(unknown.json.error.message, /agents\.nope/)
  assert.equal('value' in unknown.json, false)

  const blocked = await postJson(harness.base, { method: 'sessions.list' })
  assert.equal(blocked.status, 501)
  assert.equal(blocked.json.ok, false)
  assert.equal(blocked.json.error.code, 'not_supported')
  assert.equal(typeof blocked.json.error.hint, 'string')
  assert.ok(blocked.json.error.hint.length > 0)

  const tooLong = await postJson(harness.base, { method: 'm'.repeat(121) })
  assert.equal(tooLong.status, 400)
  assert.equal(tooLong.json.error.code, 'bad_request')
  assert.match(tooLong.json.error.message, /method 超长/)

  // Prototype keys are rejected by module parameter parsing, not silently copied.
  const polluted = await postJson(
    harness.base,
    JSON.parse('{"method":"templates.list","params":{"__proto__":{"polluted":true}}}'),
  )
  assert.equal(polluted.status, 400)
  assert.equal(polluted.json.error.code, 'bad_request')
  assert.match(polluted.json.error.message, /__proto__/)

  for (const body of [unknown, blocked, tooLong, polluted]) {
    assert.equal(body.text.includes('stack'), false, 'no stack traces in the envelope')
    assert.equal(body.text.includes(' at '), false, 'no stack frames in the envelope')
  }
})

test('dispatch context: methods receive {request, perm, log} with the documented perm flags', async (t) => {
  const home = await makeTempHome(t)
  const core = await emptyCore(home)
  const registry = createRegistry({ core, log: () => {} })
  let captured
  registry.begin([
    {
      id: 'm',
      load: async () => ({
        default: () => ({
          id: 'm',
          requires: [],
          methods: {
            'm.echo': (params, context) => {
              captured = { params, context }
              return { echoed: true }
            },
          },
        }),
      }),
    },
  ])
  const channel = createHttp({
    prefix: '/p',
    version: 'v',
    log: () => {},
    dispatch: registry.dispatch,
    health: () => ({}),
  })
  const { base } = await startServer(t, channel.handler)
  const response = await fetch(`${base}/p/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'm.echo', params: { value: [1, 2] } }),
  })
  assert.equal(response.status, 200)
  assert.deepEqual(captured.params, { value: [1, 2] })
  assert.deepEqual(captured.context.perm, { loopback: true, authenticated: true, readOnly: false })
  assert.equal(typeof captured.context.log, 'function')
  assert.equal(typeof captured.context.request, 'object')
  assert.equal(captured.context.request.headers['content-type'], 'application/json')
  assert.equal(captured.context.request.socket.remoteAddress, '127.0.0.1')
})

test('errors: every canonical code maps to its status and unknown codes stay internal', () => {
  const mapping = {
    bad_request: 400,
    forbidden: 403,
    not_found: 404,
    method_not_allowed: 405,
    conflict: 409,
    too_large: 413,
    unsupported_media_type: 415,
    unprocessable: 422,
    internal: 500,
    not_supported: 501,
    not_ready: 503,
  }
  for (const [code, status] of Object.entries(mapping)) {
    const error = new ApiError(code, 'message')
    assert.equal(error.status, status, `${code} → ${status}`)
    assert.equal(error.code, code)
    assert.equal(codeForStatus(status), code)
  }
  assert.equal(new ApiError('made_up_code', 'x').status, 500, 'unknown codes must not become 4xx')
  assert.equal(codeForStatus(418), 'internal')
  assert.equal(new ApiError('conflict', 'x', { status: 418 }).status, 418, 'explicit status wins')

  const original = new ApiError('conflict', '版本冲突', { hint: 'reload' })
  assert.equal(toApiError(original), original, 'ApiError passes through untouched')
  const wrapped = toApiError(new Error('boom '.repeat(100)))
  assert.equal(wrapped.code, 'internal')
  assert.equal(wrapped.message, '内部错误')
  assert.equal(wrapped.hint.length, 200, 'hint is bounded to 200 chars')
  assert.equal(wrapped.status, 500)
  assert.equal(toApiError('boom').hint, 'internal error')
})

test('apply: a disabled row mounts no route and writes no storage', async (t) => {
  const home = await makeTempHome(t)
  const registered = []
  const ctx = fakeCtx({ services: { webServer: { register: (route) => registered.push(route) } } })
  applyPlugin(ctx, testConfig({ enabled: false, storageDir: path.join(home, 'acc') }))

  assert.equal(registered.length, 0, 'disabled config must not mount the HTTP channel')
  assert.equal(ctx.logLines.some((line) => line.includes('disabled by config')), true)
  await assert.rejects(() => import('node:fs/promises').then(({ stat }) => stat(path.join(home, 'acc'))))
})

test('apply: invalid configuration fails loud before touching storage, ranges are exact', async (t) => {
  const home = await makeTempHome(t)
  const storageDir = path.join(home, 'acc')
  const make = () => fakeCtx({ services: { webServer: { register: () => () => {} } } })
  const base = testConfig({ storageDir })

  // Invalid configuration must throw from apply() synchronously, before any dir exists.
  const invalid = [
    [{ ...base, unknownField: 1 }, /unknown config field/],
    [{ ...base, maxBackups: 0 }, /maxBackups/],
    [{ ...base, maxBackups: 201 }, /maxBackups/],
    [{ ...base, maxBackups: 1.5 }, /maxBackups/],
    [{ ...base, usageRetentionDays: 6 }, /usageRetentionDays/],
    [{ ...base, usageRetentionDays: 731 }, /usageRetentionDays/],
    [{ ...base, usageReplaySessions: 0 }, /usageReplaySessions/],
    [{ ...base, usageReplaySessions: 2001 }, /usageReplaySessions/],
    [{ ...base, usageReplayDays: 0 }, /usageReplayDays/],
    [{ ...base, usageReplayDays: 366 }, /usageReplayDays/],
    [{ ...base, storageDir: 'relative/acc' }, /absolute/],
    [{ ...base, enabled: 'yes' }, /enabled/],
    [{ ...base, aiAnalysisEnabled: 1 }, /aiAnalysisEnabled/],
  ]
  for (const [config, pattern] of invalid) {
    assert.throws(() => applyPlugin(make(), config), pattern)
  }
  await assert.rejects(() => import('node:fs/promises').then(({ stat }) => stat(storageDir)), /ENOENT/)

  // Inclusive ends of every validated range are accepted by config validation.
  for (const accepted of [
    { maxBackups: 1 },
    { maxBackups: 200 },
    { usageRetentionDays: 7 },
    { usageRetentionDays: 730 },
    { usageReplaySessions: 1 },
    { usageReplaySessions: 2000 },
    { usageReplayDays: 1 },
    { usageReplayDays: 365 },
  ]) {
    assert.doesNotThrow(() => normalizeConfig({ ...base, ...accepted }))
  }
})

test('read-only gate: usage.prices.set and every listed write method are refused unless compatibility is ready and writable', () => {
  const makeForbidden = (msg, detail) => new ApiError('forbidden', msg, detail)
  assert.ok(HOST_WRITE_METHODS.includes('usage.prices.set'))
  for (const verdict of [{ status: 'detecting' }, { status: 'ready', readOnly: true, level: 'untested', version: '9.9' }]) {
    assert.throws(
      () => assertWriteAllowed('usage.prices.set', verdict, makeForbidden),
      (err) => err.code === 'forbidden' && err.status === 403,
    )
  }
  // Ready and writable: never throws for any listed method.
  for (const method of HOST_WRITE_METHODS) {
    assert.doesNotThrow(() => assertWriteAllowed(method, { status: 'ready', readOnly: false }, makeForbidden))
  }
  // Non-write read-only methods never blocked even when readOnly=true.
  assert.doesNotThrow(() => assertWriteAllowed('usage.prices', { status: 'ready', readOnly: true }, makeForbidden))
  assert.doesNotThrow(() => assertWriteAllowed('usage.calendar', { status: 'detecting' }, makeForbidden))
})

test('read-only gate: every HOST_WRITE_METHODS entry is a real registered RPC method', () => {
  const modules = [createAgents, createTools, createSessions, createUsage, createMeta, createDiagnostics, createTemplates, createOverview, createInstruction, createWorkspace, createHealth, createQuota, createRemote, createTemperature, createTimezone, createPrefs]
  const registered = new Set()
  for (const factory of modules) {
    const mod = factory({ config: {}, ctx: fakeCtx({ services: {} }), storage: {}, errors: {}, log: { info() {}, warn() {}, error() {} } })
    for (const key of Object.keys(mod.methods || {})) registered.add(key)
  }
  for (const method of HOST_WRITE_METHODS) {
    assert.ok(registered.has(method), `HOST_WRITE_METHODS entry "${method}" must be a registered RPC method`)
  }
})
