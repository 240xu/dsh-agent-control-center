/**
 * Diagnostics module contract:
 *  - every probe reports status + evidence + impact + action, and never invents data;
 *  - a missing service degrades that probe only;
 *  - two deliberately broken plugin-owned files are detected, repaired with a
 *    safe fix, and the re-check turns green;
 *  - a repair never touches host configuration, sessions, or a newer state schema;
 *  - the exported Markdown/JSON report carries the environment and every item.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createDiagnosticsModule from '../lib/modules/f-diagnostics.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const DAY = 24 * 60 * 60 * 1000

/**
 * Isolate DSH_HOME and DSH_INSTALL_DIR for one test and build the module.
 * @param {import('node:test').TestContext} t
 * @param {{ services?: Record<string, unknown>, siblings?: Record<string, Function>, withInstall?: boolean }} [options]
 */
async function setup(t, options = {}) {
  const home = await makeTempHome(t)
  const previousHome = process.env.DSH_HOME
  const previousInstall = process.env.DSH_INSTALL_DIR
  process.env.DSH_HOME = home
  let installDir = null
  if (options.withInstall !== false) {
    installDir = path.join(home, 'dsh-install')
    await mkdir(path.join(installDir, 'node_modules', '@deepseek-ai', 'dsh-base'), { recursive: true })
    await writeFile(path.join(installDir, 'package.json'), JSON.stringify({ name: 'dsh', version: '0.2.2-rc.5-test' }), 'utf8')
    await writeFile(
      path.join(installDir, 'node_modules', '@deepseek-ai', 'dsh-base', 'cordis.patch.yml'),
      '        - id: agent-instructions\n          name: "@deepseek-ai/dsh-agent-instructions"\n          config:\n            maxBytes: 65536\n',
      'utf8',
    )
    process.env.DSH_INSTALL_DIR = installDir
  } else {
    delete process.env.DSH_INSTALL_DIR
  }
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousInstall === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previousInstall
  })
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.1.0-test'
  const siblings = options.siblings ?? {}
  core.registry = {
    list: () => [],
    dispatch: async (method, params) => {
      const handler = siblings[method]
      if (handler === undefined) {
        const error = new Error(`未知方法：${method}`)
        error.code = 'not_found'
        throw error
      }
      return handler(params)
    },
  }
  const module = createDiagnosticsModule(core)
  return { home, installDir, core, module, config }
}

/** @returns {Promise<Record<string, any>>} */
async function run(module, params = {}) {
  return module.methods['diagnostics.run'](params)
}

/** @param {Record<string, any>} report @param {string} id */
function itemOf(report, id) {
  const item = report.items.find((entry) => entry.id === id)
  assert.ok(item !== undefined, `missing diagnostics item: ${id}`)
  return item
}

/** @returns {Record<string, any>} */
function sessionRecord(id) {
  return {
    header: { id, createdAt: 1_764_000_000_000, cwd: '/tmp/project', isSeeded: false },
    live: false,
    persisted: true,
  }
}

/** @returns {Record<string, unknown>} a host service set that answers every probe */
function healthyServices() {
  return {
    fs: { readText() {}, writeText() {}, stat() {}, listDir() {}, resolve() {} },
    sessionQuery: {
      listSessions: async () => [sessionRecord('session-1'), sessionRecord('session-2')],
      listEvents: async () => [{ type: 'turn/start' }, { type: 'assistant/message' }],
      readTitle: async () => ({ session: { id: 'session-1' }, title: 'demo' }),
      searchSessions: async () => {
        throw Object.assign(new Error('session search is disabled'), { code: 'SESSION_QUERY_SEARCH_DISABLED' })
      },
    },
    tools: {
      definitions: () => [
        { name: 'read', parameters: { type: 'object' } },
        { name: 'bash', parameters: { type: 'object' } },
      ],
      schemas: () => [],
    },
    agentPresets: { list: async () => [{ id: 'standard', isDefault: true }, { id: 'unrestricted' }], defaultId: 'standard' },
    pluginManager: {
      listPlugins: async () => [
        { entryId: 'agent-control-center', moduleName: 'dsh-agent-control-center', enabled: true, fiberPhase: 'active' },
        { entryId: 'llm', moduleName: '@deepseek-ai/dsh-llm', enabled: true, fiberPhase: 'active' },
        { entryId: 'disabled-row', moduleName: 'dsh-disabled', enabled: false, fiberPhase: null },
      ],
    },
    // The probe must pass redactSecrets; a call without it would leak keys.
    settings: {
      describe(options) {
        if (options === undefined || options.redactSecrets !== true) throw new Error('describe() must be redacted')
        return [{ ns: 'llm', secrets: [{ path: ['apiKey'], set: true }] }]
      },
    },
    credentials: {
      listRecords: async () => [{ key: 'llm-deepseek/default', kind: 'api-key' }],
      describeRecord: async () => ({ configured: true, writable: false }),
    },
    permissionPresets: {
      catalog: () => ({ options: [{ name: 'read-only' }, { name: 'auto' }], defaultOptions: [], defaultPreset: 'read-only' }),
    },
    shell: {
      get sandboxMode() {
        return 'workspace-write'
      },
    },
    approval: { config: { policy: 'ask' } },
    configEditor: {
      entries: () => [{ options: { id: 'llm' } }, { options: { id: 'agent-instructions' } }],
      documentPath: '/tmp/profile/cordis.patch.yml',
    },
    workspaceRegistry: { archiveSession() {}, unarchiveSession() {} },
    storage: { form() {} },
    webServer: { register() {} },
    connection: { requestRejection() {} },
  }
}

/** @returns {Record<string, Function>} module A and D answering their contracts */
function healthySiblings() {
  return {
    'usage.summary': () => ({ available: true, date: '2026-11-28', calls: 7, totalTokens: 1000 }),
    'agents.files': () => ({
      available: true,
      cwd: '/tmp/project',
      budget: { maxBytes: 65536, source: 'profile-file' },
      chains: {
        userGlobal: { bytes: 1200, maxBytes: 65536, omitted: [], truncated: [] },
        project: { bytes: 2400, maxBytes: 65536, omitted: [], truncated: [] },
      },
      items: [{ path: '/tmp/project/AGENTS.md', source: 'project', bytes: 2400, hash: 'a'.repeat(64), available: true }],
      total: 1,
    }),
    'agents.validate': () => ({
      available: true,
      counts: { error: 0, warn: 0, info: 0 },
      items: [],
      budget: { overBudget: false, chainBytes: { userGlobal: 1200, project: 2400 } },
    }),
  }
}

test('diagnostics: a healthy host reports every probe with evidence, impact and action', async (t) => {
  const { core, module, home } = await setup(t, { services: healthyServices(), siblings: healthySiblings() })
  await core.storage.ensureLayout()
  const report = await run(module)

  assert.match(report.generatedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(report.environment.dshVersion, '0.2.2-rc.5-test')
  assert.equal(report.environment.dshVersionSource, 'install-dir')
  assert.equal(report.environment.pluginVersion, '0.1.0-test')
  assert.ok(report.items.length >= 20, 'expected the full probe set')
  assert.equal(report.summary.total, report.items.length)

  for (const item of report.items) {
    assert.ok(['ok', 'warn', 'error', 'unknown'].includes(item.status), `${item.id}: bad status`)
    assert.equal(typeof item.evidence, 'string')
    assert.ok(item.evidence.length > 0, `${item.id}: evidence required`)
    assert.equal(typeof item.impact, 'string')
    assert.ok(item.impact.length > 0, `${item.id}: impact required`)
    assert.equal(typeof item.action, 'string')
    assert.ok(item.action.length > 0, `${item.id}: action required`)
    assert.equal(typeof item.fixable, 'boolean')
    assert.ok(['host', 'capabilities', 'presets', 'instructions', 'tools', 'sessions', 'usage', 'config', 'storage', 'permission'].includes(item.group))
  }

  assert.equal(itemOf(report, 'host.identity').status, 'ok')
  assert.equal(itemOf(report, 'host.plugins').status, 'ok')
  assert.match(itemOf(report, 'host.plugins').evidence, /failed=0/)
  assert.match(itemOf(report, 'host.plugins').evidence, /own=active/)
  assert.equal(itemOf(report, 'host.plugins').details.disabled, 1)

  const capabilities = itemOf(report, 'capabilities.summary')
  assert.ok(['ok', 'warn'].includes(capabilities.status))
  assert.equal(capabilities.details.capabilities.length, capabilities.details.total)
  for (const entry of capabilities.details.capabilities) {
    assert.equal(typeof entry.name, 'string')
    assert.equal(typeof entry.present, 'boolean')
    assert.ok(Array.isArray(entry.methods))
  }
  assert.ok(capabilities.details.missing.includes('sessionPersistence'))

  assert.equal(itemOf(report, 'presets.roster').status, 'ok')
  assert.equal(itemOf(report, 'instructions.chain').status, 'ok')
  assert.match(itemOf(report, 'instructions.chain').evidence, /budget=65536/)
  assert.match(itemOf(report, 'instructions.chain').evidence, /source=module-a/)
  assert.equal(itemOf(report, 'instructions.health').status, 'ok')
  assert.equal(itemOf(report, 'tools.registry').status, 'ok')
  assert.equal(itemOf(report, 'sessions.list').status, 'ok')
  assert.match(itemOf(report, 'sessions.list').evidence, /sessions=2/)
  assert.equal(itemOf(report, 'sessions.detail').status, 'ok')
  assert.equal(itemOf(report, 'sessions.archive').status, 'ok')
  assert.equal(itemOf(report, 'usage.interface').status, 'ok')
  assert.equal(itemOf(report, 'settings.descriptors').status, 'ok')
  assert.match(itemOf(report, 'settings.descriptors').evidence, /redacted=true/)
  assert.equal(itemOf(report, 'credentials.metadata').status, 'ok')
  assert.match(itemOf(report, 'credentials.metadata').evidence, /values=never-read/)
  assert.equal(itemOf(report, 'storage.layout').status, 'ok')
  assert.equal(itemOf(report, 'storage.write').status, 'ok')
  assert.equal(itemOf(report, 'storage.state').status, 'ok')
  assert.equal(itemOf(report, 'storage.tmp').status, 'ok')
  assert.equal(itemOf(report, 'config.editor').status, 'ok')
  assert.equal(itemOf(report, 'storage.documents').status, 'ok')
  assert.equal(itemOf(report, 'permission.tier').status, 'ok')
  assert.equal(itemOf(report, 'permission.egress').status, 'unknown')

  // Session search is disabled by the deployment: it must be caught, never "ok".
  const search = itemOf(report, 'sessions.search')
  assert.equal(search.status, 'warn')
  assert.equal(search.details.code, 'SESSION_QUERY_SEARCH_DISABLED')

  assert.equal(report.summary.error, 0)
  assert.equal(report.summary.unknown, 1)

  // A diagnostics run is read-only: the plugin home gains no host data and the
  // instruction file is never created.
  const homeEntries = (await readdir(home)).sort()
  assert.deepEqual(homeEntries, ['acc', 'dsh-install'])
})

test('diagnostics: two broken plugin-owned files are detected, repaired and re-checked green', async (t) => {
  const { core, module } = await setup(t, { services: healthyServices(), siblings: healthySiblings() })
  await core.storage.ensureLayout()

  // Problem 1: corrupt state.json. Problem 2: stale atomic-write residue in tmp.
  await writeFile(core.storage.paths.state, '{ this is not json', 'utf8')
  const residue = path.join(core.storage.paths.tmp, '.state.json.tmp.999.deadbeef')
  await writeFile(residue, 'leftover', 'utf8')
  const old = new Date(Date.now() - 2 * DAY)
  await utimes(residue, old, old)

  const before = await run(module)
  const state = itemOf(before, 'storage.state')
  const tmp = itemOf(before, 'storage.tmp')
  assert.equal(state.status, 'error')
  assert.equal(state.fixable, true)
  assert.match(state.evidence, /corrupt/)
  assert.equal(tmp.status, 'warn')
  assert.equal(tmp.fixable, true)
  assert.match(tmp.evidence, /stale=1/)
  assert.ok(before.summary.error >= 1)

  const stateFix = await module.methods['diagnostics.fix']({ id: 'storage.state' }, { perm: { authenticated: true } })
  assert.equal(stateFix.fixed, true)
  assert.equal(stateFix.before.status, 'error')
  assert.equal(stateFix.after.status, 'ok')
  assert.match(stateFix.action, /quarantine/)
  const rebuilt = JSON.parse(await readFile(core.storage.paths.state, 'utf8'))
  assert.equal(rebuilt.version, 1)
  assert.ok(typeof rebuilt.settings === 'object')
  const quarantined = (await readdir(core.storage.paths.root)).filter((name) => name.startsWith('state.json.corrupt.'))
  assert.equal(quarantined.length, 1, 'the corrupt document must be quarantined, not deleted')

  const tmpFix = await module.methods['diagnostics.fix']({ id: 'storage.tmp' }, { perm: { authenticated: true } })
  assert.equal(tmpFix.fixed, true)
  assert.equal(tmpFix.before.status, 'warn')
  assert.equal(tmpFix.after.status, 'ok')
  assert.equal((await readdir(core.storage.paths.tmp)).length, 0)

  const after = await run(module)
  assert.equal(itemOf(after, 'storage.state').status, 'ok')
  assert.equal(itemOf(after, 'storage.tmp').status, 'ok')
  assert.equal(after.summary.error, 0)

  const audit = await readFile(core.storage.paths.audit, 'utf8')
  assert.match(audit, /"op":"diagnostics\.fix"/)
  assert.match(audit, /"target":"storage\.state"/)
  assert.match(audit, /"result":"ok"/)
})

test('diagnostics: a newer state schema is reported but never auto-repaired', async (t) => {
  const { core, module } = await setup(t, { services: {}, siblings: {} })
  await core.storage.ensureLayout()
  const future = JSON.stringify({ version: 99, settings: {}, agents: {}, templates: {} })
  await writeFile(core.storage.paths.state, future, 'utf8')

  const report = await run(module)
  const state = itemOf(report, 'storage.state')
  assert.equal(state.status, 'error')
  assert.equal(state.fixable, false)
  assert.match(state.evidence, /version=99/)
  assert.equal(state.details.readOnly, true)
  assert.equal(itemOf(report, 'permission.tier').details.readOnly, true)

  await assert.rejects(
    () => module.methods['diagnostics.fix']({ id: 'storage.state' }, { perm: { authenticated: true } }),
    (error) => error.code === 'not_supported',
  )
  assert.equal(await readFile(core.storage.paths.state, 'utf8'), future)
})

test('diagnostics: a repair requires authentication and a known, fixable check id', async (t) => {
  const { module } = await setup(t, { services: {}, siblings: {} })
  await assert.rejects(
    () => module.methods['diagnostics.fix']({ id: 'storage.tmp' }, { perm: { authenticated: false } }),
    (error) => error.code === 'forbidden',
  )
  await assert.rejects(
    () => module.methods['diagnostics.fix']({ id: 'nope.nope' }, { perm: { authenticated: true } }),
    (error) => error.code === 'not_found',
  )
  await assert.rejects(
    () => module.methods['diagnostics.fix']({ id: 'host.identity' }, { perm: { authenticated: true } }),
    (error) => error.code === 'not_supported',
  )
})

test('diagnostics: missing host services degrade each probe instead of throwing', async (t) => {
  const { module } = await setup(t, { services: {}, siblings: {}, withInstall: false })
  const report = await run(module)

  assert.equal(itemOf(report, 'host.identity').status, 'warn')
  assert.match(itemOf(report, 'host.identity').evidence, /DSH_INSTALL_DIR-unset/)
  assert.equal(itemOf(report, 'host.plugins').status, 'unknown')
  assert.equal(itemOf(report, 'presets.roster').status, 'unknown')
  assert.equal(itemOf(report, 'tools.registry').status, 'unknown')
  assert.equal(itemOf(report, 'sessions.list').status, 'unknown')
  assert.equal(itemOf(report, 'sessions.search').status, 'unknown')
  assert.equal(itemOf(report, 'sessions.archive').status, 'error')
  assert.equal(itemOf(report, 'usage.interface').status, 'unknown')
  assert.equal(itemOf(report, 'settings.descriptors').status, 'unknown')
  assert.equal(itemOf(report, 'credentials.metadata').status, 'unknown')

  // The instruction chain falls back to direct file probes and says so.
  const instructions = itemOf(report, 'instructions.chain')
  assert.equal(instructions.details.source, 'fallback')
  assert.equal(instructions.details.partial, true)
  assert.equal(instructions.details.moduleA.code, 'not_found')
  assert.equal(itemOf(report, 'instructions.health').status, 'unknown')

  // The plugin cannot work without its HTTP carrier: that is an error, not a warning.
  const capabilities = itemOf(report, 'capabilities.summary')
  assert.equal(capabilities.status, 'error')
  assert.ok(capabilities.details.criticalMissing.includes('webServer'))
  assert.ok(capabilities.details.criticalMissing.includes('connection'))
  assert.ok(capabilities.details.missing.includes('sessionQuery'))

  assert.ok(report.summary.error > 0)
  assert.equal(report.summary.error + report.summary.warn + report.summary.ok + report.summary.unknown, report.items.length)
})

test('diagnostics: an over-budget chain and AGENTS.md problems are errors from module A data', async (t) => {
  const { core, module } = await setup(t, {
    services: {},
    siblings: {
      'agents.files': () => ({
        available: true,
        budget: { maxBytes: 65536, source: 'profile-file' },
        chains: { project: { bytes: 70000, maxBytes: 65536, omitted: ['x'], truncated: [] } },
        items: [
          { path: '/tmp/project/AGENTS.md', source: 'project', bytes: 70000, hash: 'b'.repeat(64), available: true },
          { path: '/tmp/project/sub/AGENTS.md', source: 'project', bytes: 10, available: false },
        ],
      }),
      'agents.validate': () => ({
        available: true,
        counts: { error: 2, warn: 1, info: 0 },
        items: [
          { file: '/tmp/project/AGENTS.md', line: 12, rule: 'unclosed-fence', severity: 'error', category: 'deterministic' },
          { file: '/tmp/project/AGENTS.md', line: 4, rule: 'empty-file', severity: 'error', category: 'deterministic' },
        ],
        budget: { overBudget: true },
      }),
    },
  })
  await core.storage.ensureLayout()
  const report = await run(module)
  const chain = itemOf(report, 'instructions.chain')
  assert.equal(chain.status, 'error')
  assert.match(chain.evidence, /unreadable=1/)
  assert.match(chain.evidence, /overBudget=1/)
  const health = itemOf(report, 'instructions.health')
  assert.equal(health.status, 'error')
  assert.match(health.evidence, /errors=2/)
  assert.equal(health.details.rules['unclosed-fence'], 1)
})

test('diagnostics: report export produces Markdown and a structured JSON document', async (t) => {
  const { core, module } = await setup(t, { services: healthyServices(), siblings: healthySiblings() })
  await core.storage.ensureLayout()

  const markdown = await module.methods['diagnostics.export']({ format: 'md' })
  assert.equal(markdown.format, 'md')
  assert.match(markdown.filename, /^acc-diagnostics-.*\.md$/)
  assert.match(markdown.text, /^# DSH Agent Control Center · 系统诊断报告/)
  assert.match(markdown.text, /## 环境指纹/)
  assert.match(markdown.text, /0\.2\.2-rc\.5-test/)
  for (const id of ['host.identity', 'capabilities.summary', 'storage.state', 'permission.egress']) {
    assert.ok(markdown.text.includes(id), `report must include ${id}`)
  }
  assert.match(markdown.text, /含文件正文、会话内容或凭据值/)

  const json = await module.methods['diagnostics.export']({ format: 'json' })
  assert.equal(json.format, 'json')
  assert.match(json.filename, /\.json$/)
  assert.equal(json.document.schemaVersion, 1)
  assert.equal(json.document.reportKind, 'dsh-agent-control-center/diagnostics')
  assert.equal(json.document.items.length, json.document.summary.total)
  assert.equal(json.document.environment.dshVersion, '0.2.2-rc.5-test')

  await assert.rejects(() => module.methods['diagnostics.export']({ format: 'xml' }), (error) => error.code === 'bad_request')

  const audit = await readFile(core.storage.paths.audit, 'utf8')
  assert.match(audit, /"op":"diagnostics\.export"/)
})

test('diagnostics: summary reuses a fresh pass and group filtering narrows the report', async (t) => {
  const { core, module } = await setup(t, { services: healthyServices(), siblings: healthySiblings() })
  await core.storage.ensureLayout()

  const first = await module.methods['diagnostics.summary']()
  assert.equal(first.cached, false)
  assert.equal(typeof first.error, 'number')
  assert.equal(typeof first.warn, 'number')

  const second = await module.methods['diagnostics.summary']()
  assert.equal(second.cached, true)
  assert.equal(second.total, first.total)

  const storageOnly = await run(module, { group: 'storage' })
  assert.ok(storageOnly.items.length >= 4)
  assert.ok(storageOnly.items.every((item) => item.group === 'storage'))
  assert.equal(storageOnly.summary.total, storageOnly.items.length)

  await assert.rejects(() => run(module, { group: 'nope' }), (error) => error.code === 'bad_request')
})

test('diagnostics: probes never leak file contents or credential values into evidence', async (t) => {
  const secret = 'sk-live-THIS-MUST-NOT-APPEAR-123456789'
  const services = healthyServices()
  services.credentials = {
    listRecords: async () => [{ key: 'llm-deepseek/default', kind: 'api-key' }],
    describeRecord: async () => ({ configured: true, writable: true }),
    // Present so a careless probe *could* leak; the module must not call it.
    resolve: async () => ({ value: secret, source: 'file' }),
    readRecord: async () => ({ kind: 'api-key', key: secret }),
  }
  services.settings = { describe: () => [{ ns: 'llm', value: { apiKey: secret }, secrets: [{ path: ['apiKey'], set: true }] }] }
  const { core, module } = await setup(t, { services, siblings: healthySiblings() })
  await core.storage.ensureLayout()
  const report = await run(module)
  const serialized = JSON.stringify(report)
  assert.equal(serialized.includes(secret), false, 'a credential value leaked into diagnostics output')
  const markdown = await module.methods['diagnostics.export']({ format: 'md' })
  assert.equal(markdown.text.includes(secret), false)
  const audit = await readFile(core.storage.paths.audit, 'utf8')
  assert.equal(audit.includes(secret), false)
})

test('diagnostics: storage residue detection tolerates a fresh in-flight temp file', async (t) => {
  const { core, module } = await setup(t, { services: {}, siblings: {} })
  await core.storage.ensureLayout()
  await writeFile(path.join(core.storage.paths.tmp, '.state.json.tmp.1234.abc'), 'in flight', 'utf8')
  const report = await run(module)
  const tmp = itemOf(report, 'storage.tmp')
  assert.equal(tmp.status, 'ok')
  assert.match(tmp.evidence, /entries=1 stale=0/)
  assert.equal(tmp.fixable, false)
  const statResult = await stat(path.join(core.storage.paths.tmp, '.state.json.tmp.1234.abc'))
  assert.ok(statResult.size > 0, 'a fresh temp file must not be cleaned by a diagnostics run')
})

test('diagnostics: instruction probes use module A real discovery when it is present (integration)', async (t) => {
  let createAgentsModule
  try {
    createAgentsModule = (await import('../lib/modules/a-agents.js')).default
  } catch (error) {
    t.skip(`module A unavailable: ${String(error && error.message)}`)
    return
  }
  const home = await makeTempHome(t)
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const ctx = {
    get() {
      throw new Error('no service')
    },
    logger: { info() {}, warn() {}, error() {} },
    effect(factory) {
      return factory()
    },
    inject(_deps, callback) {
      return callback(this)
    },
  }
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.1.0-test'
  await core.storage.ensureLayout()
  const agents = createAgentsModule(core)
  if (typeof agents.init === 'function') await agents.init()
  core.registry = {
    list: () => [],
    dispatch: async (method, params, context) => {
      const handler = agents.methods[method]
      if (typeof handler !== 'function') {
        const error = new Error(`未知方法：${method}`)
        error.code = 'not_found'
        throw error
      }
      return handler(params, context)
    },
  }
  await writeFile(path.join(home, 'AGENTS.md'), '# home rules\n\n- one rule\n', 'utf8')
  const report = await createDiagnosticsModule(core).methods['diagnostics.run']({})
  const chain = itemOf(report, 'instructions.chain')
  assert.equal(chain.details.source, 'module-a')
  assert.ok(chain.details.files >= 1)
  assert.match(chain.evidence, /source=module-a/)
  const health = itemOf(report, 'instructions.health')
  assert.ok(health.details !== null, 'agents.validate must answer')
  assert.ok(['ok', 'warn', 'error'].includes(health.status))
})

/* The AI prompt is assembled from this run's own evidence, never a fixed body. */

test('diagnostics: the AI prompt follows what the probes actually found', async (t) => {
  // A host with no services fails many probes, so the prompt must carry those
  // groups; a host that answers everything must describe a clean deployment.
  const broken = await setup(t, { services: {} })
  const bad = await broken.module.methods['diagnostics.prompt']({ refresh: true })
  assert.equal(typeof bad.text, 'string')
  assert.match(bad.text, /## 我的问题/)
  assert.match(bad.text, /## 我需要你回答/)
  assert.match(bad.text, /1\. 最可能的根因是什么？/)
  assert.match(bad.text, /优先看 error 项/, 'an error forces the triage instruction')
  assert.ok(bad.items.error + bad.items.warn + bad.items.unknown > 0)
  assert.match(bad.text, /^## (宿主能力|存储|会话|权限|指令链)/m, 'failing groups get their own headings')
  assert.ok(bad.bytes > 400 && bad.bytes <= 8192)
  assert.equal(bad.truncated, 0)
  // The question line names the failing area instead of staying generic.
  assert.match(bad.text, /出现 error 级故障/, 'the question follows the worst group')

  // A host that answers every probe produces no failure section at all.
  const healthy = await setup(t, { services: healthyServices(), siblings: healthySiblings() })
  const good = await healthy.module.methods['diagnostics.prompt']({ refresh: true })
  if (good.items.error + good.items.warn + good.items.unknown === 0) {
    assert.equal(good.text.includes('## 存储'), false, 'a clean run has no failure section')
    assert.match(good.text, /还需要额外检查什么/)
  }
})

test('diagnostics: the AI prompt never leaks a credential and reports what it hid', async (t) => {
  const { module, home } = await setup(t, { services: {} })
  const answer = await module.methods['diagnostics.prompt']({
    refresh: true,
    question: '我的配额查询一直失败 token=sk-live-abcdef123456',
  })
  assert.equal(answer.text.includes('sk-live-abcdef123456'), false, 'a token never reaches the prompt')
  assert.equal(answer.text.includes(home), false, 'the home prefix is shortened to ~')
  assert.ok(answer.redactions >= 1, `redactions counted: ${answer.redactions}`)
})

test('diagnostics: an oversized run is truncated by priority and says how much it dropped', async (t) => {
  const { module } = await setup(t, { services: {} })
  const report = await module.methods['diagnostics.run']({ refresh: true })
  const anomalies = report.items.filter((item) => item.status !== 'ok').length
  assert.ok(anomalies > 6, `the fixture must have enough failures: ${anomalies}`)
  // A producer may ask for a smaller prompt; that is what makes the ceiling
  // reachable, so the drop path is exercised rather than assumed.
  // 2600 leaves room for the fixed instruction sections but not for every
  // anomaly line, which is exactly the case the ceiling exists for.
  const answer = await module.methods['diagnostics.prompt']({ refresh: true, maxBytes: 2600 })
  assert.ok(answer.bytes <= 2600, `bytes ${answer.bytes} must respect the requested ceiling`)
  assert.ok(answer.truncated > 0, 'a 1 KB ceiling must drop items')
  assert.match(answer.text, /已丢弃/)
  assert.equal(
    answer.included.length + answer.truncated,
    anomalies,
    'every anomaly is either written or counted as dropped',
  )
})

test('diagnostics: the question line accepts an operator override, redacted', async (t) => {
  const { module } = await setup(t, { services: {} })
  const answer = await module.methods['diagnostics.prompt']({ refresh: true, question: '我的配额查询一直失败，token=sk-live-abcdef123456' })
  assert.match(answer.text, /我的配额查询一直失败/)
  assert.equal(answer.text.includes('sk-live-abcdef123456'), false)
})

test('diagnostics: generating the prompt never writes the prompt body to disk', async (t) => {
  const { module, home } = await setup(t, { services: {} })
  const answer = await module.methods['diagnostics.prompt']({ refresh: true })
  assert.ok(answer.bytes > 0)
  const auditFile = path.join(home, 'acc', 'audit.jsonl')
  const text = await readFile(auditFile, 'utf8').catch(() => '')
  assert.match(text, /"op":"diagnostics\.prompt"/, 'the generation is recorded')
  assert.equal(text.includes(answer.text), false, 'the prompt body is never written to disk')
})

test('diagnostics: config lines only list what differs from the shipped defaults', async (t) => {
  const { module } = await setup(t, { services: {} })
  const answer = await module.methods['diagnostics.prompt']({ refresh: true })
  const section = answer.text.split('## 关键配置')[1] ?? ''
  // testConfig sets these two away from the shipped defaults, so they appear.
  assert.match(section, /maxBackups=/)
  assert.match(section, /usageRetentionDays=/)
  // A value still at its default must not be listed.
  assert.equal(section.includes('exposeDelete=false'), false)
})

test('diagnostics: a preset whose declared export does not exist says so', async (t) => {
  // "never started" is what the host knows; the missing export is the cause, and
  // the probe should name it instead of leaving the operator to guess.
  const installDir = await makeTempHome(t)
  const pkgDir = path.join(installDir, 'node_modules', '@deepseek-ai', 'dsh-tool-subagent-control')
  await mkdir(pkgDir, { recursive: true })
  await writeFile(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-tool-subagent-control',
    exports: { '.': './lib/index.js', './locale/*.json': './locale/*.json' },
  }))
  const presets = {
    defaultId: 'standard',
    list: async () => [
      { id: 'standard' },
      { id: 'android-re', broken: 'tool-subagent-list-agents (@deepseek-ai/dsh-tool-subagent-control/list-agents): never started' },
    ],
  }
  const { module } = await setup(t, { services: { agentPresets: presets }, withInstall: false })
  // Point the install dir at the fixture so the probe resolves that package.
  process.env.DSH_INSTALL_DIR = installDir
  const report = await module.methods['diagnostics.run']({ refresh: true })
  const item = itemOf(report, 'presets.roster')
  assert.equal(item.status, 'warn')
  const row = item.details.broken.find((entry) => entry.id === 'android-re')
  assert.ok(row, JSON.stringify(item.details.broken))
  assert.match(String(row.hint), /没有导出 \.\/list-agents/)
  assert.match(String(row.hint), /\.\//, 'the hint lists what the version does provide')
})

test('diagnostics: a forced recheck invalidates the overview summary cache', async (t) => {
  const services = healthyServices()
  let plugins = await services.pluginManager.listPlugins()
  services.pluginManager = { listPlugins: async () => plugins }
  const { module } = await setup(t, { services, siblings: healthySiblings() })
  const first = await module.methods['diagnostics.summary']()
  const warm = await module.methods['diagnostics.summary']()
  assert.equal(warm.cached, true, 'a second summary inside the TTL is served from cache')
  plugins = []
  await module.methods['diagnostics.run']({ refresh: true })
  const after = await module.methods['diagnostics.summary']()
  assert.equal(after.cached, false, 'run({refresh:true}) must drop the cached summary')
  assert.notEqual(after.generatedAt, first.generatedAt)
})
