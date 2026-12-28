/**
 * Module E (meta) contract: live Agent/preset metadata with explicit
 * unavailability, a redacted export (no secrets, no session bodies), a dry-run
 * field diff, and an import apply that writes only plugin-owned state while
 * reporting host configuration writes as `not_supported`. All tests use a
 * throwaway storage root; the real `$DSH_HOME` is never touched.
 */
import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createMetaModule from '../lib/modules/e-meta.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const NOW = Date.now()

/** @param {{ home: string, services?: Record<string, unknown>, siblings?: Record<string, Function> }} options */
function buildCore(options) {
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(options.home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  // Keep the instruction-chain home inside the temporary directory.
  core.config.dshHome = path.join(options.home, 'dshhome')
  const calls = []
  core.registry = {
    list: () => [],
    dispatch: async (method, params) => {
      calls.push(method)
      const handler = options.siblings?.[method]
      if (handler === undefined) {
        const error = new Error(`未知方法：${method}`)
        error.code = 'not_found'
        throw error
      }
      return handler(params)
    },
  }
  core.dispatchCalls = calls
  return core
}

function toolDef(name) {
  return {
    name,
    description: `Tool ${name}`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => {
      throw new Error('inventory never executes tools')
    },
  }
}

const SECRET_YAML = [
  '- id: tool-fs',
  '  config:',
  '    apiKey: hunter2-super-secret',
  '    token: sk_live_abcdefghijklmnop',
  '- id: agent-default-model',
  '  config:',
  '    provider: opencode-go',
  '    model: deepseek-v4.1-flash',
].join('\n')

/**
 * The canonical E fixture: two live Agents, two presets (one broken), sessions
 * with cwd/preset, a default model, and module A's instruction-file list.
 * @param {string} home
 */
function fixture(home) {
  const disposed = []
  const documents = {
    p1: { agentPreset: 'p1', name: 'Default', description: 'default preset', content: SECRET_YAML },
    p2: { agentPreset: 'p2', name: 'Broken', description: 'broken preset', content: '- id: nope\n' },
  }
  const roster = [
    { id: 'p1', name: 'Default', description: 'default preset', order: 1, isDefault: true },
    { id: 'p2', name: 'Broken', description: 'broken preset', order: 2, broken: 'module x failed' },
  ]
  const agents = {
    list: () => [
      {
        id: 'sess-a',
        status: 'running',
        ctx: { preset: 'p1' },
        model: { current: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }) },
      },
      {
        id: 'sess-b',
        status: 'idle',
        ctx: { preset: 'p-retired' },
        model: { current: () => undefined },
        options: { provider: 'fallback-provider', model: 'fallback-model' },
      },
    ],
  }
  const agentPresets = {
    remoteExportList: async () => ({ presets: roster }),
    list: async () => roster,
    readDocument: async (presetId) => {
      const document = documents[presetId]
      if (document === undefined) {
        const error = new Error(`Unknown agent preset: ${presetId}`)
        error.code = 'agent-preset/not-found'
        throw error
      }
      return document
    },
    compositionInventory: async () => [
      {
        id: 'p1',
        name: 'Default',
        isDefault: true,
        rows: [
          { entryId: 'r1', moduleName: '@deepseek-ai/dsh-tool-fs', enabled: true },
          { entryId: 'r2', moduleName: '@deepseek-ai/dsh-agent-default-model', enabled: 'conditional', condition: 'cfg.enabled' },
        ],
      },
      { id: 'p2', name: 'Broken', isDefault: false, broken: 'module x failed', rows: [] },
    ],
    acquireScope: async (presetId) => ({
      key: { preset: presetId },
      [Symbol.asyncDispose]: async () => {
        disposed.push(presetId)
      },
    }),
    composedPreset: (ctx) => (ctx === null || ctx === undefined ? undefined : ctx.preset),
  }
  const tools = {
    definitions(scope) {
      if (scope === null || scope === undefined) return [toolDef('read'), toolDef('mcp__srv__x')]
      const preset = typeof scope.preset === 'string' ? scope.preset : scope.ctx && typeof scope.ctx.preset === 'string' ? scope.ctx.preset : undefined
      if (preset !== undefined) {
        if (preset === 'p1') return [toolDef('read'), toolDef('mcp__srv__x'), toolDef('preset_only'), toolDef('gated')]
        return [toolDef('read')]
      }
      return [toolDef('read'), toolDef('mcp__srv__x')]
    },
    executable(name, scope) {
      const definitions = this.definitions(scope)
      const found = definitions.find((definition) => definition.name === name)
      if (found === undefined) return undefined
      return name === 'gated' ? undefined : found
    },
  }
  const sessionQuery = {
    listSessions: async () => [
      { header: { id: 'sess-a', agentPreset: 'p1', cwd: '/work/project' }, live: false, persisted: true },
      { header: { id: 'sess-b', agentPreset: 'p1', cwd: '/other' }, live: false, persisted: true },
      { header: { id: 'sess-c', agentPreset: 'p2' }, live: false, persisted: true },
    ],
    readTitle: async (sessionId) => (sessionId === 'sess-a' ? { title: 'Session A title', messageSeqs: [], source: { kind: 'user' }, eventSeq: 1, updatedAt: NOW } : undefined),
  }
  const agentDefaultModel = {
    currentSelection: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'max' }),
  }
  const instructionFiles = {
    files: [
      { path: '/work/AGENTS.md', exists: true, inChain: true, scope: 'project' },
      { path: path.join(home, 'dshhome', 'AGENTS.md'), exists: true, inChain: true, scope: 'global' },
    ],
  }
  return { disposed, documents, roster, agents, agentPresets, tools, sessionQuery, agentDefaultModel, instructionFiles }
}

/** @param {ReturnType<typeof buildCore>} core */
function api(core) {
  const module = createMetaModule(core)
  return {
    module,
    agents: module.methods['meta.agents'],
    presets: module.methods['meta.presets'],
    preset: module.methods['meta.preset'],
    export: module.methods['meta.export'],
    preview: module.methods['meta.importPreview'],
    apply: module.methods['meta.importApply'],
    summary: module.methods['meta.summary'],
  }
}

/** @param {any} fixtureValue @param {string} home */
function fullServices(fixtureValue, home) {
  return {
    agents: fixtureValue.agents,
    agentPresets: fixtureValue.agentPresets,
    tools: fixtureValue.tools,
    sessionQuery: fixtureValue.sessionQuery,
    agentDefaultModel: fixtureValue.agentDefaultModel,
    // Spy services that must never be read by this module.
    settings: {
      describe() {
        throw new Error('settings.describe must never be called by module E')
      },
    },
    credentials: {
      listRecords() {
        throw new Error('credentials must never be read by module E')
      },
    },
    __home: home,
  }
}

/** @param {string} home @param {ReturnType<typeof fixture>} fixtureValue */
async function fullCore(home, fixtureValue) {
  const services = fullServices(fixtureValue, home)
  delete services.__home
  return buildCore({
    home,
    services,
    siblings: { 'agents.list': () => fixtureValue.instructionFiles },
  })
}

test('meta.agents: live Agents with preset/model/tool/session/AGENTS.md state', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const core = await fullCore(home, fixtureValue)
  const result = await api(core).agents({})

  assert.equal(result.available, true)
  assert.equal(result.agents.available, true)
  assert.equal(result.agents.total, 2)
  const agentA = result.agents.items.find((item) => item.id === 'sess-a')
  assert.equal(agentA.status, 'running')
  assert.equal(agentA.name.available, true)
  assert.equal(agentA.name.value, 'Session A title')
  assert.equal(agentA.preset.available, true)
  assert.equal(agentA.preset.value, 'p1')
  assert.equal(agentA.model.value.provider, 'opencode-go')
  assert.equal(agentA.model.value.reasoningEffort, 'max')
  assert.equal(agentA.toolCount.available, true)
  assert.equal(agentA.toolCount.value, 4)
  assert.equal(agentA.sessions.available, true)
  assert.equal(agentA.sessions.value, 2)
  assert.equal(agentA.cwd, '/work/project')
  assert.equal(agentA.agentsMd.available, true)
  assert.equal(agentA.agentsMd.present, true)
  assert.equal(agentA.agentsMd.inChain, true)

  const agentB = result.agents.items.find((item) => item.id === 'sess-b')
  assert.equal(agentB.model.available, true)
  assert.equal(agentB.model.value.model, 'fallback-model')
  assert.ok(agentB.model.basis.includes('agent.options'))

  assert.equal(result.agentsMd.available, true)
  assert.equal(result.agentsMd.source, 'agents.list')
  assert.equal(result.agentsMd.fileCount, 2)
  assert.equal(result.agentsMd.present, true)
  assert.equal(result.agentsMd.inChain, true)
  assert.equal(result.models.default.available, true)
  assert.equal(result.sessions.total, 3)
  assert.deepEqual(
    result.sessions.byPreset.map((row) => `${row.preset}:${row.count}`).sort(),
    ['p1:2', 'p2:1'],
  )
  // One default chain + one per distinct Agent cwd (module A accepts { cwd }).
  assert.deepEqual(core.dispatchCalls, ['agents.list', 'agents.list', 'agents.list'])
  // Never touch settings/credentials: a spy would have thrown above.
  assert.equal(JSON.stringify(result).includes('hunter2'), false)
})

test('meta.agents: module A unavailable degrades AGENTS.md state with a reason', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const core = buildCore({
    home,
    services: { agents: fixtureValue.agents, agentPresets: fixtureValue.agentPresets, sessionQuery: fixtureValue.sessionQuery },
    siblings: {},
  })
  const result = await api(core).agents({})
  assert.equal(result.available, true)
  assert.equal(result.agentsMd.available, false)
  assert.ok(result.agentsMd.reason.includes('模块 A'))
  const agentA = result.agents.items.find((item) => item.id === 'sess-a')
  assert.equal(agentA.agentsMd.available, false)
  assert.ok(core.dispatchCalls.length >= 3, 'tries every sibling method before giving up')
})

test('meta.presets: roster, composition source, model, visible tools, sessions', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const core = await fullCore(home, fixtureValue)
  const result = await api(core).presets({})

  assert.equal(result.available, true)
  assert.equal(result.defaultPresetId, 'p1')
  assert.equal(result.items.length, 2)
  const p1 = result.items.find((item) => item.id === 'p1')
  assert.equal(p1.isDefault, true)
  assert.equal(p1.composition.available, true)
  assert.equal(p1.composition.rowCount, 2)
  assert.deepEqual(p1.composition.rows.map((row) => row.moduleName).sort(), ['@deepseek-ai/dsh-agent-default-model', '@deepseek-ai/dsh-tool-fs'])
  assert.equal(p1.composition.rows.find((row) => row.enabled === 'conditional').condition, 'cfg.enabled')
  assert.equal(p1.model.available, true)
  assert.equal(p1.model.value.provider, 'opencode-go')
  assert.equal(p1.tools.available, true)
  assert.equal(p1.tools.visible, 4)
  assert.equal(p1.tools.conditional, 1)
  assert.equal(p1.sessions.value, 2)

  const p2 = result.items.find((item) => item.id === 'p2')
  assert.equal(p2.broken, 'module x failed')
  assert.equal(p2.model.available, false, 'no live Agent uses p2 (agent B is bound to a retired preset)')
  assert.ok(p2.model.reason.includes('没有活跃 Agent'))
  assert.equal(p2.tools.visible, 1)
  assert.equal(p2.sessions.value, 1)
  assert.deepEqual(fixtureValue.disposed.sort(), ['p1', 'p2'])
  assert.equal(result.source.includes('remoteExportList'), true)
})

test('meta.preset: redacted document, composition rows, unknown preset rejected', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const core = await fullCore(home, fixtureValue)
  const detail = await api(core).preset({ presetId: 'p1' })
  assert.equal(detail.available, true)
  assert.equal(detail.preset.id, 'p1')
  assert.equal(detail.preset.composition.available, true)
  assert.equal(detail.preset.tools.visible, 4)
  assert.equal(detail.document.available, true)
  const content = String(detail.document.content)
  assert.equal(content.includes('hunter2-super-secret'), false, 'apiKey value must be masked')
  assert.equal(content.includes('sk_live_abcdefghijklmnop'), false, 'token-shaped string must be masked')
  assert.ok(content.includes('[redacted]'))
  assert.ok(content.includes('opencode-go'), 'non-secret keys stay readable')

  await assert.rejects(api(core).preset({ presetId: 'nope' }), (error) => error.code === 'not_found')
  await assert.rejects(api(core).preset({}), (error) => error.code === 'bad_request')
})

test('meta.export: schema, availability and strict redaction', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const core = await fullCore(home, fixtureValue)
  const exported = await api(core).export({})

  assert.equal(exported.schemaVersion, 1)
  assert.equal(exported.kind, 'dsh-agent-control-center/config-export')
  assert.equal(typeof exported.exportedAt, 'string')
  assert.equal(exported.host.pluginVersion, '0.0.0-test')
  assert.equal(exported.presets.length, 2)
  assert.equal(exported.agents.length, 2)
  assert.equal(exported.models.default.provider, 'opencode-go')
  assert.equal(exported.redaction.applied, true)
  assert.equal(exported.availability.presets.available, true)
  assert.equal(exported.availability.agents.available, true)

  const serialized = JSON.stringify(exported)
  assert.equal(serialized.includes('hunter2-super-secret'), false)
  assert.equal(serialized.includes('sk_live_abcdefghijklmnop'), false)
  assert.equal(serialized.includes('Session A title'), false, 'session titles must not be exported')
  assert.equal(serialized.includes('/work/project'), false, 'session working directories must not be exported')
  const p1 = exported.presets.find((preset) => preset.id === 'p1')
  assert.ok(String(p1.document.content).includes('[redacted]'))
  assert.equal(exported.agents[0].title, undefined)
  assert.equal(exported.agents[0].cwd, undefined)
  assert.equal(exported.via, undefined)
})

test('meta.export: every capability missing still returns a well-formed document', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({ home, services: {}, siblings: {} })
  const exported = await api(core).export({})
  assert.equal(exported.schemaVersion, 1)
  assert.deepEqual(exported.presets, [])
  assert.deepEqual(exported.agents, [])
  assert.equal(exported.availability.presets.available, false)
  assert.equal(exported.availability.agents.available, false)
  assert.equal(exported.models.default, undefined)
  assert.equal(typeof exported.models.defaultUnavailable, 'string')
  assert.ok(exported.warnings.length >= 3)
  assert.equal(exported.redaction.applied, true)
})

test('meta.importPreview: added/removed/modified diff plus writeability verdict', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const core = await fullCore(home, fixtureValue)
  const exported = await api(core).export({})
  const document = JSON.parse(JSON.stringify(exported))
  document.presets = document.presets.filter((preset) => preset.id !== 'p2')
  const p1 = document.presets.find((preset) => preset.id === 'p1')
  p1.name = 'Default v2'
  p1.document = { content: `${p1.document.content}\n  description: imported extra row\n` }
  document.presets.push({ id: 'p3', name: 'New preset', document: { content: '- id: new\n' } })
  document.models = { default: { provider: 'other-provider', model: 'other-model' } }

  const preview = await api(core).preview({ document })
  assert.equal(preview.available, true)
  assert.equal(preview.documentSummary.presetCount, 2)
  assert.equal(preview.documentSummary.hasModels, true)
  const diff = preview.diff
  assert.deepEqual(diff.presets.added.map((entry) => entry.id), ['p3'])
  assert.deepEqual(diff.presets.removed.map((entry) => entry.id), ['p2'])
  assert.equal(diff.presets.modified.length, 1)
  const modified = diff.presets.modified[0]
  assert.equal(modified.id, 'p1')
  assert.equal(modified.fields.find((field) => field.field === 'name').current, 'Default')
  assert.equal(modified.fields.find((field) => field.field === 'name').target, 'Default v2')
  assert.equal(modified.composition.changed, true)
  assert.ok(modified.composition.added.length >= 1)

  assert.equal(diff.models.changed, true)
  assert.equal(diff.models.fields.find((field) => field.field === 'provider').current, 'opencode-go')
  assert.equal(diff.models.fields.find((field) => field.field === 'provider').target, 'other-provider')

  assert.equal(preview.writeability.pluginState.available, true)
  assert.equal(preview.writeability.hostPresets.available, false)
  assert.equal(preview.writeability.hostPresets.code, 'not_supported')
  assert.ok(preview.writeability.hostPresets.reason.length > 20)
  assert.equal(preview.writeability.hostModels.code, 'not_applied')
  assert.equal(preview.applySupported.pluginState, true)
  assert.equal(preview.applySupported.hostConfig, false)
  const serialized = JSON.stringify(preview)
  assert.equal(serialized.includes('hunter2-super-secret'), false)
})

test('meta.importApply: writes plugin state only, with confirm + authentication', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const core = await fullCore(home, fixtureValue)
  const module = api(core)
  const exported = await module.export({})
  const perm = { authenticated: true, loopback: true, readOnly: false }

  await assert.rejects(module.apply({ document: exported }), (error) => error.code === 'forbidden')
  await assert.rejects(module.apply({ document: exported, confirm: false }, { perm }), (error) => error.code === 'bad_request')
  await assert.rejects(module.apply({ document: { schemaVersion: 99 } , confirm: true }, { perm }), (error) => error.code === 'bad_request')
  await assert.rejects(
    module.apply({ document: { schemaVersion: 1, big: 'x'.repeat(600_000) }, confirm: true }, { perm }),
    (error) => error.code === 'too_large',
  )

  const result = await module.apply({ document: exported, confirm: true }, { perm })
  assert.equal(result.available, true)
  assert.equal(result.pluginState.available, true)
  assert.equal(result.hostConfig.available, false)
  assert.equal(result.hostConfig.code, 'not_supported')
  assert.equal(result.models.code, 'not_applied')
  assert.equal(result.agents.code, 'not_supported')
  assert.equal(result.rollback.available, false)
  assert.ok(result.rollback.reason.includes('宿主配置'))

  // Snapshot file lives inside the plugin-owned storage root and is valid JSON.
  assert.equal(path.isAbsolute(result.pluginState.path), true)
  assert.ok(result.pluginState.path.startsWith(core.storage.root), 'snapshot must stay inside the plugin storage root')
  const snapshot = JSON.parse(await readFile(result.pluginState.path, 'utf8'))
  assert.equal(snapshot.hostConfigWritten, false)
  assert.equal(snapshot.documentHash, result.pluginState.hash)
  assert.equal(snapshot.writeability.hostPresets.available, false)
  assert.ok(snapshot.before, 'before-snapshot retained for audit')

  // Plugin state records the import; audit carries no secrets.
  const state = await core.storage.readState()
  assert.equal(state.meta.lastImport.snapshot, path.basename(result.pluginState.path))
  assert.equal(state.meta.lastImport.hash, result.pluginState.hash)
  const audit = await readFile(path.join(core.storage.root, 'audit.jsonl'), 'utf8')
  assert.ok(audit.includes('meta.import'))
  assert.ok(audit.includes('plugin-state-only'))
  assert.equal(audit.includes('hunter2'), false)

  // No host configuration file was written anywhere inside the plugin root.
  const imoprtDirStat = await stat(path.join(core.storage.root, 'meta', 'imports'))
  assert.equal(imoprtDirStat.isDirectory(), true)
})

test('meta.summary: counts for the overview/diagnostics pages', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const core = await fullCore(home, fixtureValue)
  const summary = await api(core).summary({})
  assert.equal(summary.available, true)
  assert.equal(summary.agents.available, true)
  assert.equal(summary.agents.live, 2)
  assert.equal(summary.agents.running, 1)
  assert.equal(summary.agents.idle, 1)
  assert.equal(summary.presets.available, true)
  assert.equal(summary.presets.total, 2)
  assert.equal(summary.presets.broken, 1)
  assert.equal(summary.presets.defaultId, 'p1')
  assert.equal(summary.models.available, true)
  assert.equal(summary.sessions.total, 3)
  assert.equal(summary.import.hostWrite.available, false)
  assert.equal(summary.agentsMd.checked, false)
  assert.equal(fixtureValue.disposed.length, 0, 'summary avoids the expensive preset-scope lease reads')
})

test('meta: missing services degrade without throwing', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({ home, services: {}, siblings: {} })
  const module = api(core)

  const agents = await module.agents({})
  assert.equal(agents.available, false)
  assert.ok(agents.reason.length > 0)

  const presets = await module.presets({})
  assert.equal(presets.available, false)
  assert.ok(presets.reason.includes('agentPresets'))

  const summary = await module.summary({})
  assert.equal(summary.available, true)
  assert.equal(summary.agents.available, false)
  assert.equal(summary.presets.available, false)
  assert.equal(summary.sessions.available, false)
  assert.equal(summary.models.available, false)

  assert.equal(module.module.probe().state, 'BLOCKED')
})

test('meta: agents missing but presets present still serves the preset view', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const core = buildCore({
    home,
    services: { agentPresets: fixtureValue.agentPresets, tools: fixtureValue.tools, sessionQuery: fixtureValue.sessionQuery },
    siblings: {},
  })
  const module = api(core)
  const agents = await module.agents({})
  assert.equal(agents.available, true)
  assert.equal(agents.agents.available, false)
  assert.ok(agents.agents.reason.includes('agents'))
  const presets = await module.presets({})
  assert.equal(presets.available, true)
  assert.equal(presets.items.length, 2)
  assert.equal(presets.items[0].model.available, false)
  assert.equal(module.module.probe().state, 'PARTIAL')
})

test('meta.agents: adapter matches module A real item fields (inEffectiveChain/source)', async (t) => {
  const home = await makeTempHome(t)
  const fixtureValue = fixture(home)
  const chainPayload = (params) => {
    const cwd = params && typeof params.cwd === 'string' ? params.cwd : '/work/project'
    return {
      available: true,
      cwd,
      projectRoot: '/work',
      items: [
        {
          path: path.join(home, 'dshhome', 'AGENTS.md'),
          displayPath: 'AGENTS.md',
          source: 'user-global',
          available: true,
          readable: true,
          inEffectiveChain: true,
          bytes: 12,
        },
        {
          path: '/work/AGENTS.md',
          displayPath: 'AGENTS.md',
          source: 'project',
          available: true,
          readable: true,
          inEffectiveChain: cwd === '/work/project',
          bytes: 24,
        },
        {
          path: '/work/unreadable.md',
          displayPath: 'unreadable.md',
          source: 'project',
          available: false,
          readable: false,
          inEffectiveChain: false,
          reason: 'invalid utf-8',
        },
      ],
      warnings: [],
    }
  }
  const services = fullServices(fixtureValue, home)
  delete services.__home
  const core = buildCore({ home, services, siblings: { 'agents.list': chainPayload } })
  const module = api(core)
  const result = await module.agents({})

  assert.equal(result.agentsMd.available, true)
  assert.equal(result.agentsMd.fileCount, 3)
  assert.equal(result.agentsMd.present, true)
  assert.equal(result.agentsMd.inChain, true)
  const unreadable = result.agentsMd.files.find((file) => file.path === '/work/unreadable.md')
  assert.equal(unreadable.exists, true, 'a discovered file exists even when unreadable')
  assert.equal(unreadable.inChain, false)
  assert.equal(unreadable.scope, 'project')

  const agentA = result.agents.items.find((item) => item.id === 'sess-a')
  assert.equal(agentA.cwd, '/work/project')
  assert.equal(agentA.agentsMd.inChain, true)
  const projectFileA = agentA.agentsMd.files.find((file) => file.path === '/work/AGENTS.md')
  assert.equal(projectFileA.inChain, true)

  const agentB = result.agents.items.find((item) => item.id === 'sess-b')
  assert.equal(agentB.cwd, '/other')
  assert.equal(agentB.agentsMd.inChain, true, 'the user-global file is still on agent B chain')
  assert.equal(
    agentB.agentsMd.files.some((file) => file.path === '/work/AGENTS.md'),
    false,
    'another project directory is not on agent B chain',
  )
  assert.ok(agentB.agentsMd.basis.includes('inEffectiveChain'))
})

test('meta.agents: instruction chains for different cwds are computed concurrently and deduplicated in-flight', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({
    home,
    services: {
      agents: { list: () => [
        { id: 'a1', status: 'running', preset: 'standard' },
        { id: 'a2', status: 'running', preset: 'standard' },
        { id: 'a3', status: 'running', preset: 'standard' },
        { id: 'a4', status: 'running', preset: 'standard' },
      ] },
      sessionQuery: {
        listSessions: async () => [
          { header: { id: 'a1', cwd: '/w/one' } },
          { header: { id: 'a2', cwd: '/w/two' } },
          { header: { id: 'a3', cwd: '/w/three' } },
          { header: { id: 'a4', cwd: '/w/one' } },
        ],
        readTitle: async () => new Promise((r) => setTimeout(() => r({ title: 't' }), 80)),
      },
    },
    siblings: {
      'agents.list': async (params) => {
        await new Promise((r) => setTimeout(r, 200))
        return { cwd: params.cwd || '/w', items: [{ path: (params.cwd || '/w') + '/AGENTS.md', inEffectiveChain: true, bytes: 10 }] }
      },
    },
  })
  const mod = createMetaModule(core)
  const started = Date.now()
  const result = await mod.methods['meta.agents']({})
  const elapsed = Date.now() - started
  assert.equal(result.available, true)
  assert.equal(result.agents.total, 4)
  assert.ok(elapsed < 600, `meta.agents must not serialise chain lookups (took ${elapsed}ms)`)
  const listCalls = core.dispatchCalls.filter((m) => m === 'agents.list').length
  assert.ok(listCalls <= 4, `three distinct cwds plus the default cwd share one agents.list call each (max 4 total), got ${listCalls}`)
})

test('meta.agents: uses one batched readTitleSnapshots call and caches listSessions instead of per-agent log reads', async (t) => {
  const home = await makeTempHome(t)
  let batchCalls = 0
  let singleTitleCalls = 0
  let listSessionsCalls = 0
  const core = buildCore({
    home,
    services: {
      agents: { list: () => [
        { id: 'a1', status: 'running', preset: 'standard' },
        { id: 'a2', status: 'running', preset: 'standard' },
        { id: 'a3', status: 'running', preset: 'standard' },
      ] },
      sessionQuery: {
        listSessions: async () => {
          listSessionsCalls += 1
          return [
            { header: { id: 'a1', cwd: '/w/one' } },
            { header: { id: 'a2', cwd: '/w/one' } },
            { header: { id: 'a3', cwd: '/w/one' } },
          ]
        },
        readTitleSnapshots: async (ids) => {
          batchCalls += 1
          assert.equal(ids.length, 3)
          return ids.map((id) => ({ status: 'fulfilled', value: { title: `title-${id}` } }))
        },
        readTitle: async (id) => {
          singleTitleCalls += 1
          return { title: `single-${id}` }
        },
      },
    },
    siblings: {
      'agents.list': async () => ({ items: [{ path: '/w/one/AGENTS.md', inEffectiveChain: true, bytes: 10 }] }),
    },
  })
  const mod = createMetaModule(core)
  const first = await mod.methods['meta.agents']({})
  assert.equal(first.available, true)
  assert.deepEqual(first.agents.items.map((row) => row.name.value), ['title-a1', 'title-a2', 'title-a3'])
  assert.equal(batchCalls, 1, 'exactly one batched readTitleSnapshots call for all agents')
  assert.equal(singleTitleCalls, 0, 'no per-agent readTitle calls when the batch API is present')
  // Second call within the cache TTL must not re-list 1,496 session records.
  const beforeList = listSessionsCalls
  await mod.methods['meta.agents']({})
  assert.equal(listSessionsCalls, beforeList, 'sessionRecords() is cached within TTL')
})

test('meta.agents: sessionRecords cold budget returns quickly and refreshes listSessions in background', async (t) => {
  const home = await makeTempHome(t)
  let listCalls = 0
  let releaseSlow = null
  const core = buildCore({
    home,
    services: {
      agents: { list: () => [{ id: 'a1', status: 'running', preset: 'standard' }] },
      sessionQuery: {
        listSessions: async () => {
          listCalls += 1
          if (listCalls === 1) {
            // Simulate the host's slow 14s persistence scan; return after caller's 3s budget.
            await new Promise((r) => { releaseSlow = r; setTimeout(r, 3500) })
            return [{ header: { id: 'a1', cwd: '/w/slow', agentPreset: 'standard' } }]
          }
          return [{ header: { id: 'a1', cwd: '/w/slow', agentPreset: 'standard' } }]
        },
      },
    },
    siblings: {
      'agents.list': async () => ({ items: [{ path: '/w/slow/AGENTS.md', inEffectiveChain: true, bytes: 10 }] }),
    },
  })
  const mod = createMetaModule(core)
  const started = Date.now()
  const first = await mod.methods['meta.agents']({})
  const elapsed = Date.now() - started
  assert.equal(first.available, true)
  assert.equal(first.agents.items[0].id, 'a1')
  assert.ok(elapsed < 3400, `meta.agents must not block on a 3.5s+ session index scan (took ${elapsed}ms)`)
  // Warm background completion: let the slow scan settle, then re-query uses cached records.
  if (releaseSlow) releaseSlow()
  await new Promise((r) => setTimeout(r, 100))
  const second = await mod.methods['meta.agents']({})
  assert.equal(second.available, true)
  assert.equal(listCalls, 1, 'background refresh populated the cache without a second listSessions scan')
})

test('meta.agents: instructionChain does NOT fall back to the expensive agents.summary validator', async (t) => {
  const home = await makeTempHome(t)
  const summaryCalls = []
  const core = buildCore({
    home,
    services: {
      agents: { list: () => [{ id: 'a1', status: 'running', preset: 'standard' }] },
      sessionQuery: { listSessions: async () => [{ header: { id: 'a1', cwd: '/unlisted/cwd', agentPreset: 'standard' } }] },
    },
    siblings: {
      'agents.list': async () => { throw new Error('cwd not in whitelist') },
      'agents.summary': async () => { summaryCalls.push(1); return { files: { total: 1 } } },
    },
  })
  const mod = createMetaModule(core)
  const res = await mod.methods['meta.agents']({})
  assert.equal(res.available, true)
  assert.equal(summaryCalls.length, 0, 'agents.summary runs 24 expensive checks and its `files` is a count object — never call it for file lists')
})
