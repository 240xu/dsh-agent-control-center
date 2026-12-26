/**
 * Health module contract:
 *  - every probe answers from a named host source and records its evidence;
 *  - settings metadata is projection-only: namespace ids, revisions, secret
 *    *key names* — never `schema` / `value` / `base` / `user`, and a planted
 *    provider key cannot appear anywhere in the serialized answer;
 *  - the client-bundle scan is static, bounded, and reports duplicate
 *    `settings.section` ids with every owner;
 *  - a missing, throwing, or path-fence-denied source degrades that one probe
 *    with a Chinese reason and an actionable hint, never a thrown error;
 *  - the summary concurrently folds the four probes into counts and the worst
 *    severity, and stays JSON-serializable under the 2 MiB response budget.
 */
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import { createPathFence } from '../lib/core/paths.js'
import createHealthModule from '../lib/modules/l-health.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const SECRET = 'sk-abcdefghijklmnopqrstuvwxyz'
const STATIC_SCAN_NOTE = '静态扫描：只覆盖构建产物内的字面量注册，可能漏检动态生成的 id'
const METHODS = ['health.compat', 'health.drift', 'health.origins', 'health.plugins', 'health.sections', 'health.settings', 'health.summary']

/**
 * Isolate `$DSH_HOME` for one test and build a real core around a fake Cordis
 * context. The path fence is replaceable because the production fence refuses
 * `$DSH_HOME/profiles` by policy; scan tests exercise the same `resolveRead`
 * contract through a fence that admits the temporary home.
 * @param {import('node:test').TestContext} t
 * @param {{
 *   services?: Record<string, unknown>,
 *   fence?: Record<string, unknown>,
 *   fenceFactory?: (home: string) => Record<string, unknown>,
 *   caps?: unknown,
 *   compatibility?: Record<string, unknown>,
 *   configOverride?: Record<string, unknown>,
 * }} [options]
 */
async function setup(t, options = {}) {
  const home = await makeTempHome(t)
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.3.1-test'
  if (typeof options.fenceFactory === 'function') core.paths = options.fenceFactory(home)
  else if (options.fence !== undefined) core.paths = options.fence
  if (options.caps !== undefined) core.caps = options.caps
  if (options.compatibility !== undefined) core.compatibility = options.compatibility
  if (options.configOverride !== undefined) core.config = options.configOverride
  return { home, ctx, core, module: createHealthModule(core) }
}

/** @param {string} home */
function homeFence(home) {
  return createPathFence({ readRoots: [home], writeRoots: [home] })
}

/**
 * Write one client bundle the static scan can find.
 * @param {string} home
 * @param {string} profile
 * @param {string} packageName
 * @param {string} filename
 * @param {string} content
 */
async function writeBundle(home, profile, packageName, filename, content) {
  const dir = path.join(home, 'profiles', profile, 'node_modules', ...packageName.split('/'))
  const target = path.join(dir, filename)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
}

/**
 * Minimal built-bundle text with one literal settings-section registration.
 * @param {string} id
 * @param {'colon' | 'equals'} [assignment]
 */
function sectionBundle(id, assignment = 'colon') {
  // Shaped like the registrations real plugins ship: the slot name is always
  // `settings.section` and the section id is the neighbouring `id` literal.
  const idLiteral = assignment === 'equals' ? `id = "${id}"` : `id: '${id}'`
  return [
    'window.__ModuleLoader__.load(() => {',
    '  const slots = { inject() {}, register() {} }',
    "  slots.inject('settings.section', () => slots.register({",
    `    name: 'settings.section',`,
    `    ${idLiteral},`,
    '    order: 20',
    '  }))',
    '})',
    '',
  ].join('\n')
}

/** Settings service whose descriptors deliberately carry plaintext secrets in
 * `value`; only metadata may survive projection. */
function settingsService() {
  return {
    describe(callOptions) {
      if (callOptions === undefined || callOptions.redactSecrets !== true) {
        throw new Error('describe() must be called with redactSecrets:true')
      }
      return [
        {
          ns: 'llm-deepseek',
          revision: 3,
          autoGenerate: false,
          schema: { type: 'object' },
          value: { model: 'deepseek-flash', apiKey: SECRET },
          base: { model: 'deepseek-flash' },
          user: { model: 'deepseek-flash' },
          applies: 'live',
          secrets: [{ path: ['apiKey'], set: true }],
        },
        {
          ns: 'agent-control-center',
          revision: 1,
          autoGenerate: true,
          value: { maxBackups: 20 },
          base: { maxBackups: 20 },
          user: {},
          secrets: [],
        },
        { ns: 'no-user-value', revision: 0, autoGenerate: true, secrets: [] },
      ]
    },
  }
}

/** Plugin rows with one shared module and one unaddressable row. */
function pluginService() {
  return {
    listPlugins: async () => [
      { entryId: 'agent-control-center', moduleName: 'dsh-agent-control-center', patchId: 'row-acc' },
      { entryId: 'acc-alias', moduleName: 'dsh-agent-control-center' },
      { entryId: 'locked', moduleName: 'dsh-locked', readOnlyReason: 'unaddressable' },
    ],
  }
}

/* ------------------------------------------------------------------------- */
/* Module contract                                                           */
/* ------------------------------------------------------------------------- */

test('health: module metadata and method namespaces match the contract', async (t) => {
  const { module } = await setup(t)
  assert.equal(module.id, 'health')
  assert.equal(module.title, 'nav.health')
  assert.equal(module.order, 75)
  assert.deepEqual(module.requires, [])
  assert.equal(typeof module.init, 'function')
  assert.equal(await module.init(), undefined)
  assert.deepEqual(Object.keys(module.methods).sort(), METHODS)
  for (const name of METHODS) {
    assert.equal(typeof module.methods[name], 'function')
    assert.ok(name.startsWith('health.'), `${name} must stay in the health namespace`)
  }
})

test('health: probe is FULL whenever ctx is accessible', async (t) => {
  const { module } = await setup(t)
  assert.deepEqual(module.probe(), { state: 'FULL', detail: '' })
})

test('health: probe is BLOCKED without an accessible ctx', async (t) => {
  const { core, module } = await setup(t)
  core.ctx = undefined
  const probe = module.probe()
  assert.equal(probe.state, 'BLOCKED')
  assert.equal(typeof probe.detail, 'string')
  assert.ok(probe.detail.length > 0)
})

test('health: a non-object params bag is rejected as a structured 400', async (t) => {
  const { module } = await setup(t)
  for (const name of METHODS) {
    await assert.rejects(
      () => module.methods[name]('not-an-object'),
      (error) => error.code === 'bad_request' && error.status === 400 && typeof error.hint === 'string',
    )
  }
})

/* ------------------------------------------------------------------------- */
/* health.plugins                                                            */
/* ------------------------------------------------------------------------- */

test('health.plugins: rows carry ids, patch ids and nulls for absent fields', async (t) => {
  const { module } = await setup(t, {
    services: { pluginManager: { listPlugins: async () => [
      { entryId: 'agent-control-center', moduleName: 'dsh-agent-control-center', patchId: 'row-acc' },
      { entryId: 'managed', moduleName: 'dsh-managed', readOnlyReason: 'management-required' },
    ] } },
  })
  const result = await module.methods['health.plugins']()
  assert.equal(result.available, true)
  assert.equal(result.source, 'pluginManager')
  assert.deepEqual(result.items[0], {
    entryId: 'agent-control-center',
    moduleName: 'dsh-agent-control-center',
    patchId: 'row-acc',
    readOnlyReason: null,
  })
  assert.deepEqual(result.items[1], {
    entryId: 'managed',
    moduleName: 'dsh-managed',
    patchId: null,
    readOnlyReason: 'management-required',
  })
  assert.deepEqual(result.anomalies, [])
})

test('health.plugins: one module loaded by two entries is informational, not an anomaly', async (t) => {
  // Real profiles load one module per preset variant; flagging that as an anomaly
  // produced 3-6 false warnings on every profile.
  const { module } = await setup(t, { services: { pluginManager: pluginService() } })
  const result = await module.methods['health.plugins']()
  assert.equal(result.available, true)
  assert.deepEqual(result.anomalies, [])
  assert.equal(result.sharedTotal, 1)
  assert.deepEqual(result.shared, [
    { moduleName: 'dsh-agent-control-center', count: 2, entryIds: ['agent-control-center', 'acc-alias'] },
  ])
})

test('health.plugins: an unaddressable row is counted, not reported as an anomaly', async (t) => {
  const { module } = await setup(t, { services: { pluginManager: pluginService() } })
  const result = await module.methods['health.plugins']()
  assert.equal(result.readOnlyCount, 1)
  assert.deepEqual(result.anomalies, [])
  assert.equal(result.items.find((row) => row.entryId === 'locked').readOnlyReason, 'unaddressable')
})

test('health.plugins: rows that cannot load are anomalies', async (t) => {
  const { module } = await setup(t, {
    services: { pluginManager: { listPlugins: async () => [
      { entryId: 'broken', moduleName: '' },
      { entryId: 'twice', moduleName: 'dsh-a' },
      { entryId: 'twice', moduleName: 'dsh-b' },
    ] } },
  })
  const result = await module.methods['health.plugins']()
  const kinds = result.anomalies.map((entry) => entry.kind).sort()
  assert.deepEqual(kinds, ['duplicate-entry', 'missing-module'])
  assert.ok(result.anomalies.some((entry) => entry.kind === 'missing-module' && entry.detail.includes('broken')))
  assert.ok(result.anomalies.some((entry) => entry.kind === 'duplicate-entry' && entry.detail.includes('twice')))
})

test('health.plugins: a missing pluginManager degrades instead of throwing', async (t) => {
  const { module } = await setup(t)
  const result = await module.methods['health.plugins']()
  assert.equal(result.available, false)
  assert.ok(result.reason.includes('pluginManager'))
  assert.equal(typeof result.hint, 'string')
})

test('health.plugins: a throwing listPlugins degrades instead of throwing', async (t) => {
  const { module } = await setup(t, {
    services: { pluginManager: { listPlugins: async () => { throw new Error('host exploded') } } },
  })
  const result = await module.methods['health.plugins']()
  assert.equal(result.available, false)
  assert.ok(result.reason.includes('读取插件清单失败'))
  assert.ok(result.hint.includes('host exploded'))
})

/* ------------------------------------------------------------------------- */
/* health.settings                                                           */
/* ------------------------------------------------------------------------- */

test('health.settings: only metadata is projected and a planted key never serializes', async (t) => {
  const { module } = await setup(t, { services: { settings: settingsService() } })
  const result = await module.methods['health.settings']()
  assert.equal(result.available, true)
  assert.equal(result.redactionVerified, true)
  assert.equal(result.namespaces.length, 3)
  assert.deepEqual(result.namespaces[0], {
    ns: 'llm-deepseek',
    revision: 3,
    autoGenerate: false,
    hasValue: true,
    secretKeys: ['apiKey'],
  })
  assert.deepEqual(result.namespaces[1].secretKeys, [])
  assert.equal(result.namespaces[2].hasValue, false)
  assert.deepEqual(result.own, { ns: 'acc', declared: true, enabled: true })
  const serialized = JSON.stringify(result)
  assert.equal(serialized.includes(SECRET), false, 'a plaintext provider key must never leave the module')
  for (const namespace of result.namespaces) {
    for (const forbidden of ['schema', 'value', 'base', 'user']) {
      assert.equal(forbidden in namespace, false, `${forbidden} must not be projected`)
    }
  }
  assert.ok(result.note.includes('redactSecrets'))
})

test('health.settings: an absent own plugin row is declared=false', async (t) => {
  const { module } = await setup(t, { services: { settings: settingsService() }, configOverride: {} })
  const result = await module.methods['health.settings']()
  assert.equal(result.available, true)
  assert.deepEqual(result.own, { ns: 'acc', declared: false, enabled: false })
})

test('health.settings: a disabled own plugin row is declared=true and enabled=false', async (t) => {
  const { module } = await setup(t, { services: { settings: settingsService() }, configOverride: { enabled: false } })
  const result = await module.methods['health.settings']()
  assert.deepEqual(result.own, { ns: 'acc', declared: true, enabled: false })
})

test('health.settings: unredacted secrets are flagged and their values never echoed', async (t) => {
  const { module } = await setup(t, {
    services: { settings: { describe: () => [
      { ns: 'leaky', revision: 2, autoGenerate: true, secrets: [{ path: [SECRET], set: true }] },
    ] } },
  })
  const result = await module.methods['health.settings']()
  assert.equal(result.available, true)
  assert.equal(result.redactionVerified, false)
  assert.deepEqual(result.namespaces[0].secretKeys, ['[redacted]'])
  assert.equal(JSON.stringify(result).includes(SECRET), false)
  assert.ok(result.note.includes('原值已丢弃'))
})

test('health.settings: a missing settings service degrades with the own row still known', async (t) => {
  const { module } = await setup(t)
  const result = await module.methods['health.settings']()
  assert.equal(result.available, false)
  assert.ok(result.reason.includes('settings.describe'))
  assert.deepEqual(result.own, { ns: 'acc', declared: true, enabled: true })
  assert.equal(result.redactionVerified, false)
})

test('health.settings: a host-like double without secrets slots is scoped in the note', async (t) => {
  const { module } = await setup(t, {
    services: { settings: { describe: () => [{ ns: 'bare', revision: 0, autoGenerate: true, value: { apiKey: SECRET } }] } },
  })
  const result = await module.methods['health.settings']()
  assert.equal(result.available, true)
  assert.equal(result.redactionVerified, true)
  assert.equal(JSON.stringify(result).includes(SECRET), false)
  assert.ok(result.note.includes('未返回 secrets'))
})

/* ------------------------------------------------------------------------- */
/* health.sections                                                           */
/* ------------------------------------------------------------------------- */

test('health.sections: static scan finds literal registrations in client.js and index.js', async (t) => {
  // The production fence refuses $DSH_HOME/profiles by policy; the scan sees the
  // same read contract through a fence that admits the temporary home.
  const { home, module } = await setup(t, { fenceFactory: homeFence })
  await writeBundle(home, 'web', 'dsh-alpha', 'client.js', sectionBundle('alpha-settings'))
  await writeBundle(home, 'web', 'dsh-beta', 'client.js', sectionBundle('beta-settings', 'equals'))
  await writeBundle(home, 'headless', '@scope/dsh-gamma', 'index.js', sectionBundle('gamma-settings'))
  const result = await module.methods['health.sections']()
  assert.equal(result.available, true)
  assert.equal(result.method, 'static-scan')
  assert.deepEqual(result.scanned, { packages: 3, files: 3 })
  // The plugin's own section is known by constant and joins the inventory.
  assert.equal(result.sections.length, 4)
  assert.deepEqual(result.own, {
    id: 'agent-control-center',
    owner: 'dsh-agent-control-center',
    source: 'plugin-constant',
    scanned: false,
  })
  assert.equal(result.note, STATIC_SCAN_NOTE)
  const ids = new Set(result.sections.map((entry) => entry.id))
  assert.deepEqual([...ids].sort(), ['agent-control-center', 'alpha-settings', 'beta-settings', 'gamma-settings'])
  const alpha = result.sections.find((entry) => entry.id === 'alpha-settings')
  const gamma = result.sections.find((entry) => entry.id === 'gamma-settings')
  assert.equal(alpha.owner, 'dsh-alpha')
  assert.ok(alpha.file.endsWith('client.js'))
  assert.equal(gamma.owner, '@scope/dsh-gamma')
  assert.ok(gamma.file.endsWith('index.js'))
  for (const entry of result.sections) {
    assert.equal(path.isAbsolute(entry.file), false, 'scan answers stay relative to DSH_HOME')
  }
  assert.deepEqual(result.conflicts, [])
})

test('health.sections: a bundle that only names the section falls back to the name literal', async (t) => {
  const { home, module } = await setup(t, { fenceFactory: homeFence })
  await writeBundle(home, 'web', 'dsh-legacy', 'client.js', [
    "slots.inject('settings.section', () => slots.register({",
    "  name: 'legacy-settings'",
    '}))',
  ].join('\n'))
  const result = await module.methods['health.sections']()
  assert.equal(result.available, true)
  assert.deepEqual(result.sections.map((entry) => entry.id).sort(), ['agent-control-center', 'legacy-settings'])
})

test('health.sections: the same section id in two packages is a duplicate-id conflict', async (t) => {
  const { home, module } = await setup(t, { fenceFactory: homeFence })
  await writeBundle(home, 'web', 'dsh-alpha', 'client.js', sectionBundle('shared-settings'))
  await writeBundle(home, 'web', 'dsh-beta', 'client.js', sectionBundle('shared-settings'))
  const result = await module.methods['health.sections']()
  assert.equal(result.available, true)
  assert.equal(result.conflicts.length, 1)
  const conflict = result.conflicts[0]
  assert.equal(conflict.kind, 'duplicate-id')
  assert.equal(conflict.id, 'shared-settings')
  assert.deepEqual(conflict.owners, ['dsh-alpha', 'dsh-beta'])
  assert.equal(typeof conflict.suggestion, 'string')
  assert.ok(conflict.suggestion.includes('shared-settings'))
})

test('health.sections: a missing profiles directory degrades with a hint', async (t) => {
  const { module } = await setup(t, { fenceFactory: homeFence })
  const result = await module.methods['health.sections']()
  assert.equal(result.available, false)
  assert.ok(result.reason.includes('profiles'))
  assert.equal(typeof result.hint, 'string')
})

test('health.sections: a path-fence denial degrades instead of throwing', async (t) => {
  const fence = createPathFence({
    readRoots: [process.cwd()],
    deny: (absolute) => (absolute.includes(`${path.sep}profiles`) ? '模拟围栏拒绝：profiles 属于宿主内部数据' : null),
  })
  const { module } = await setup(t, { fence })
  const result = await module.methods['health.sections']()
  assert.equal(result.available, false)
  assert.ok(result.reason.includes('路径围栏拒绝'))
  assert.equal(typeof result.hint, 'string')
  assert.ok(result.hint.includes('模拟围栏拒绝'))
  assert.equal(result.note, STATIC_SCAN_NOTE)
})

/* ------------------------------------------------------------------------- */
/* health.compat                                                             */
/* ------------------------------------------------------------------------- */

test('health.compat: a live compatibility verdict is preferred', async (t) => {
  const { module } = await setup(t, {
    compatibility: {
      current: () => ({
        level: 'full',
        version: '0.2.2-rc.5',
        readOnly: false,
        reasons: [{ code: 'version-tested', severity: 'info', text: '宿主版本已实测' }],
      }),
    },
  })
  const result = await module.methods['health.compat']()
  assert.equal(result.available, true)
  assert.equal(result.source, 'compatibility.current')
  assert.equal(result.level, 'full')
  assert.equal(result.version, '0.2.2-rc.5')
  assert.equal(result.readOnly, false)
  assert.deepEqual(result.reasons, [{ code: 'version-tested', severity: 'info', text: '宿主版本已实测' }])
})

test('health.compat: without core.compatibility the local evaluate degrades read-only', async (t) => {
  const { module } = await setup(t, { services: { pluginManager: { listPlugins: async () => [] } } })
  const result = await module.methods['health.compat']()
  assert.equal(result.available, true)
  assert.equal(result.source, 'compat.evaluate')
  assert.equal(result.version, null)
  assert.equal(result.readOnly, true)
  assert.equal(result.level, 'degraded')
  assert.equal(result.reasons[0].code, 'version-unknown')
})

test('health.compat: without a compatibility verdict or caps snapshot it is unavailable', async (t) => {
  const { module } = await setup(t, { caps: null })
  const result = await module.methods['health.compat']()
  assert.equal(result.available, false)
  assert.ok(result.reason.includes('兼容层不可用'))
  assert.equal(typeof result.hint, 'string')
})

/* ------------------------------------------------------------------------- */
/* health.summary                                                            */
/* ------------------------------------------------------------------------- */

test('health.summary: concurrent fold reports counts and the worst section', async (t) => {
  const { home, module } = await setup(t, {
    services: { pluginManager: pluginService(), settings: settingsService() },
    fenceFactory: homeFence,
  })
  await writeBundle(home, 'web', 'dsh-alpha', 'client.js', sectionBundle('shared-settings'))
  await writeBundle(home, 'web', 'dsh-beta', 'client.js', sectionBundle('shared-settings'))
  const summary = await module.methods['health.summary']()
  assert.match(summary.generatedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.deepEqual(summary.plugins, { total: 3, anomalies: 0, shared: 1 })
  assert.deepEqual(summary.settings, {
    namespaces: 3,
    own: { ns: 'acc', declared: true, enabled: true },
    redactionVerified: true,
  })
  assert.deepEqual(summary.sections, { count: 3, conflicts: 1 })
  assert.equal(summary.drift.checked, true)
  assert.equal(summary.drift.count, 0)
  assert.equal(summary.compat.level, 'degraded')
  assert.equal(summary.compat.readOnly, true)
  // The shared settings section is the only remaining warning: plugin composition
  // no longer contributes a warn, and matching sections are reported as a conflict.
  assert.deepEqual(summary.worst, { severity: 'warn', id: 'sections' })
  const serialized = JSON.stringify(summary)
  assert.ok(serialized.length < 2 * 1024 * 1024, 'summary must stay under the response budget')
  assert.equal(serialized.includes(SECRET), false)
})

test('health.summary: four unavailable probes produce an error worst and never throw', async (t) => {
  const { module } = await setup(t, { caps: null })
  const summary = await module.methods['health.summary']()
  assert.equal(summary.plugins.total, null)
  assert.equal(summary.settings.namespaces, null)
  assert.equal(summary.sections.count, null)
  assert.equal(summary.compat.level, null)
  assert.deepEqual(summary.worst, { severity: 'error', id: 'plugins' })
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(summary)))
})

test('health.sections: a large plugin bundle is scanned and the total read budget is honoured', async (t) => {
  const { home, module } = await setup(t, { fenceFactory: homeFence })
  // 900 KiB: over the old 512 KiB cap, under the raised one.
  const padding = '/*' + 'x'.repeat(900 * 1024) + '*/\n'
  await writeBundle(home, 'web', 'dsh-big', 'lib/client.js', padding + sectionBundle('big-settings'))
  const result = await module.methods['health.sections']()
  assert.equal(result.available, true)
  assert.ok(result.scanned.files >= 1)
  assert.deepEqual(result.sections.map((entry) => entry.id).sort(), ['agent-control-center', 'big-settings'])
})

/* health.drift                                                               */

/** @param {Array<Record<string, unknown>>} rows */
function pluginManagerWith(rows, bundles) {
  return {
    listPlugins: async () => rows,
    ...(bundles === undefined ? {} : { listBundles: async () => bundles }),
  }
}

/** @param {string[]} ids */
function configEditorWith(ids) {
  return { entries: () => ids.map((id) => ({ options: { id }, fiber: {} })) }
}

test('health.drift: a declared-and-running profile reports no drift', async (t) => {
  const { module } = await setup(t, {
    services: {
      pluginManager: pluginManagerWith([
        { entryId: 'acc', moduleName: 'dsh-agent-control-center', enabled: true, fiberPhase: 'active', patchId: 'acc' },
        { entryId: 'web', moduleName: '@deepseek-ai/dsh-web', enabled: true, fiberPhase: 'active', patchId: 'web' },
      ]),
      configEditor: configEditorWith(['acc', 'web']),
    },
  })
  const drift = await module.methods['health.drift']()
  assert.equal(drift.available, true)
  assert.equal(drift.drifts.length, 0)
  assert.equal(drift.rows.length, 2)
  assert.equal(drift.mountedRows, 2)
  assert.deepEqual(drift.self, {
    entryId: 'acc',
    profileId: 'acc',
    enabled: true,
    fiberPhase: 'active',
    addressable: true,
    inProfile: true,
  })
})

test('health.drift: enabled but not active is reported with a suggestion', async (t) => {
  const { module } = await setup(t, {
    services: {
      pluginManager: pluginManagerWith([
        { entryId: 'slow', moduleName: 'dsh-slow', enabled: true, fiberPhase: 'pending', patchId: 'slow' },
      ]),
      configEditor: configEditorWith(['slow']),
    },
  })
  const drift = await module.methods['health.drift']()
  assert.deepEqual(drift.drifts.map((entry) => entry.kind), ['enabled-not-running'])
  assert.match(drift.drifts[0].detail, /pending/)
  assert.equal(typeof drift.drifts[0].suggestion, 'string')
})

test('health.drift: a startup failure is the most severe drift', async (t) => {
  const { home, module } = await setup(t, {
    fenceFactory: homeFence,
    services: {
      pluginManager: pluginManagerWith([
        { entryId: 'bad', moduleName: 'dsh-bad', enabled: false, fiberPhase: 'failed', diagnostic: 'EACCES reading /x' },
      ]),
      configEditor: configEditorWith(['bad']),
      // A working settings service and a readable fence keep the other sections
      // out of the worst-section tie, so the failing plugin row is what ranks.
      settings: settingsService(),
    },
  })
  // A present profiles tree keeps the section scan out of the error class.
  await writeBundle(home, 'web', 'dsh-plain', 'client.js', '/* no registrations */')
  const drift = await module.methods['health.drift']()
  assert.deepEqual(drift.drifts.map((entry) => entry.kind).sort(), ['startup-failed'])
  assert.match(drift.drifts[0].detail, /EACCES/)
  const summary = await module.methods['health.summary']()
  assert.equal(summary.worst.id, 'drift', 'a failed plugin outranks a warning')
  assert.equal(summary.worst.severity, 'error')
})

test('health.drift: disabled but still active is reported', async (t) => {
  const { module } = await setup(t, {
    services: {
      pluginManager: pluginManagerWith([
        { entryId: 'stale', moduleName: 'dsh-stale', enabled: false, fiberPhase: 'active', patchId: 'stale' },
      ]),
      configEditor: configEditorWith(['stale']),
    },
  })
  const drift = await module.methods['health.drift']()
  assert.deepEqual(drift.drifts.map((entry) => entry.kind), ['disabled-but-running'])
})

test('health.drift: a bundle-owned row is accounted for, not reported as drift', async (t) => {
  const { module } = await setup(t, {
    services: {
      pluginManager: pluginManagerWith([
        { entryId: 'bundle-owned', moduleName: 'dsh-bundled', enabled: true, fiberPhase: 'active', patchId: 'bundle-owned' },
      ]),
      configEditor: configEditorWith(['other']),
    },
  })
  const drift = await module.methods['health.drift']()
  assert.deepEqual(drift.drifts, [], 'a row outside the profile patch is normal, not drift')
  assert.equal(drift.inProfileRows, 0)
  assert.equal(drift.notes.some((note) => note.includes('bundle')), true)
  // `include:` prefixes are normalized before comparing with profile ids.
  const prefixed = await setup(t, {
    services: {
      pluginManager: pluginManagerWith([
        { entryId: 'include:acc', moduleName: 'dsh-agent-control-center', enabled: true, fiberPhase: 'active', patchId: 'acc' },
      ]),
      configEditor: configEditorWith(['acc']),
    },
  })
  const normalized = await prefixed.module.methods['health.drift']()
  assert.equal(normalized.inProfileRows, 1)
  assert.equal(normalized.self.profileId, 'acc')
  assert.equal(normalized.drifts.length, 0)
})

test('health.drift: a missing bundle is a declared-not-installed drift', async (t) => {
  const { module } = await setup(t, {
    services: {
      pluginManager: pluginManagerWith([], [
        { name: 'dsh-ghost', availability: 'missing' },
        { name: 'dsh-present', availability: 'installation' },
      ]),
      configEditor: configEditorWith([]),
    },
  })
  // The bundle half is opt-in: without the flag the answer says it did not look.
  const shallow = await module.methods['health.drift']()
  assert.equal(shallow.bundlesChecked, false)
  assert.equal(shallow.notes.some((note) => note.includes('includeBundles')), true)
  const drift = await module.methods['health.drift']({ includeBundles: true })
  assert.equal(drift.bundlesChecked, true)
  assert.deepEqual(drift.drifts.map((entry) => entry.kind), ['declared-not-installed'])
  assert.equal(drift.drifts[0].id, 'dsh-ghost')
})

test('health.drift: missing services degrade to notes instead of throwing', async (t) => {
  const { module } = await setup(t)
  const drift = await module.methods['health.drift']()
  assert.equal(drift.available, false)
  assert.equal(drift.rows.length, 0)
  assert.equal(drift.drifts.length, 0)
  assert.equal(drift.notes.length >= 2, true)
  assert.match(drift.note, /路径围栏/)
})

test('health.drift: a throwing plugin manager is contained', async (t) => {
  const { module } = await setup(t, {
    services: {
      pluginManager: { listPlugins: async () => { throw new Error('ipc closed') } },
      configEditor: configEditorWith(['x']),
    },
  })
  const drift = await module.methods['health.drift']()
  assert.equal(drift.available, true, 'the editor side still answers')
  assert.equal(drift.mountedRows, 1)
  assert.equal(drift.notes.some((note) => note.includes('ipc closed')), true)
})

test('health: the access allow-list explains host and plugin verdicts from real decisions', async (t) => {
  const origin = 'https://dsh.sepic.space'
  const { core, module } = await setup(t, {
    services: {
      webServer: { host: '127.0.0.1', protocol: 'http:' },
      webApp: { getAdvertisedUrl: () => `${origin}/` },
    },
  })
  core.config.allowedOrigins = [origin]
  // The startup wiring owns the real loopback probe; here it is a stub that
  // answers like the host layer does: 401 for the declared pair, 403 otherwise.
  const probed = []
  core.accessProbe = async ({ host, origin: requestOrigin }) => {
    probed.push({ host, origin: requestOrigin })
    return requestOrigin === undefined ? { status: 401, detail: '' } : { status: host === 'dsh.sepic.space' && requestOrigin === origin ? 401 : 403, detail: '' }
  }
  core.recordAccess({
    path: '/__agent-control-center/api',
    method: 'POST',
    status: 403,
    layer: 'host',
    code: 'origin_mismatch',
    host: 'dsh.sepic.space:38085',
    origin,
    site: 'same-origin',
    address: '127.0.0.1',
  })

  const answer = await module.methods['health.origins']({
    probe: [
      { host: 'dsh.sepic.space', origin },
      { host: 'evil.example', origin: 'https://evil.example' },
    ],
  })
  assert.equal(answer.available, true)
  assert.equal(answer.enforcement, 'host-connection')
  assert.equal(answer.configured.length, 1)
  assert.equal(answer.configured[0].origin, origin)
  assert.equal(answer.configured[0].authority, 'dsh.sepic.space')
  assert.equal(answer.listener.host, '127.0.0.1')
  assert.equal(answer.advertisedUrl, `${origin}/`)
  assert.equal(answer.recent.length, 1)
  assert.equal(answer.recent[0].status, 403)
  assert.equal(answer.recent[0].layer, 'host')
  assert.match(answer.recent[0].verdict, /Origin/)
  assert.equal(answer.counts.rejected403, 1)
  assert.equal(answer.probes.length, 2)
  assert.equal(answer.probes[0].hostLayer.verdict, 'trusted', '401 means the source is trusted')
  assert.equal(answer.probes[0].hostLayer.status, 401)
  assert.equal(answer.probes[0].pluginLayer.accepted, true, 'the plugin has no source fence: the host admitted it')
  assert.deepEqual(answer.probes[1].hostLayer.verdict, 'untrusted')
  assert.equal(answer.probes[1].pluginLayer.accepted, true, 'the plugin does not second-guess the host')
  assert.equal(probed.length, 2, 'each probe is one real loopback request')
  assert.ok(answer.notes.some((note) => note.includes('--trusted-host')), 'the host-layer ownership is stated')

  // Without the startup probe the layer is unknown, never guessed.
  const standalone = await setup(t, { services: {} })
  standalone.core.config.allowedOrigins = [origin]
  const fenceAnswer = await standalone.module.methods['health.origins']({ probe: [{ host: 'dsh.sepic.space', origin }] })
  assert.equal(fenceAnswer.enforcement, 'host-only')
  assert.equal(fenceAnswer.probes[0].hostLayer.verdict, 'unknown')
  assert.equal(fenceAnswer.probes[0].pluginLayer.accepted, true)
  assert.ok(fenceAnswer.notes.some((note) => note.includes('插件未提供宿主层探测')))
})

test('health.summary: drift is marked unchecked when pluginManager is unavailable', async (t) => {
  const { module } = await setup(t, {})
  const summary = await module.methods['health.summary']()
  assert.equal(summary.drift.checked, false)
  assert.equal(summary.drift.count, null)
})
