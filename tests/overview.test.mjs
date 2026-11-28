/**
 * Overview module contract: real counts when the capability exists, an explicit
 * unavailable state with a reason when it does not, and never a fabricated 0.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createOverviewModule from '../lib/modules/h-overview.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

/** @param {{ home: string, services?: Record<string, unknown>, siblings?: Record<string, Function>, modules?: any[] }} options */
function buildCore(options) {
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(options.home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  core.registry = {
    list: () => options.modules ?? [],
    dispatch: async (method, params) => {
      const handler = options.siblings?.[method]
      if (handler === undefined) {
        const error = new Error(`未知方法：${method}`)
        error.code = 'not_found'
        throw error
      }
      return handler(params)
    },
  }
  return core
}

test('overview: real counts from host services', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({
    home,
    services: {
      sessionQuery: { listSessions: async () => [{ id: 'a' }, { id: 'b' }, { id: 'c' }] },
      agentPresets: { list: async () => [{ id: 'p1' }, { id: 'p2' }] },
      tools: { schemas: () => [{ name: 'read' }, { name: 'bash' }] },
    },
    modules: [
      { id: 'overview', titleKey: 'nav.overview', state: 'FULL', detail: '', methods: ['overview.summary'] },
    ],
    siblings: {
      'usage.summary': () => ({ available: true, date: '2026-11-28', calls: 12, totalTokens: 3456 }),
      'agents.summary': () => ({ available: true, files: 2, issues: 1 }),
      'diagnostics.summary': () => ({ available: true, errors: 0, warnings: 2 }),
    },
  })
  const summary = await createOverviewModule(core).methods['overview.summary']()
  assert.equal(summary.counts.sessions.available, true)
  assert.equal(summary.counts.sessions.value, 3)
  assert.equal(summary.counts.presets.value, 2)
  assert.equal(summary.counts.tools.value, 2)
  assert.equal(summary.usageToday.calls, 12)
  assert.equal(summary.agents.issues, 1)
  assert.equal(summary.diagnostics.warnings, 2)
  assert.equal(summary.environment.pluginVersion, '0.0.0-test')
  assert.ok(summary.environment.storageRoot.endsWith(path.join('acc')))
  assert.equal(summary.modules[0].id, 'overview')
  assert.equal(summary.pluginVersion, '0.0.0-test')
})

test('overview: missing capability is unavailable with a reason, never zero', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({ home, services: {}, siblings: {} })
  const summary = await createOverviewModule(core).methods['overview.summary']()
  for (const key of ['sessions', 'presets', 'tools']) {
    assert.equal(summary.counts[key].available, false, `${key} must not claim availability`)
    assert.equal(typeof summary.counts[key].reason, 'string')
    assert.ok(summary.counts[key].reason.length > 0)
    assert.equal(summary.counts[key].value, undefined)
  }
  assert.equal(summary.usageToday.available, false)
  assert.ok(summary.usageToday.reason.includes('未知方法'))
  assert.ok(summary.capabilities.missing.includes('sessionQuery'))
  assert.equal(summary.capabilities.total > 0, true)
})

test('overview: a throwing service degrades that count only', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({
    home,
    services: {
      sessionQuery: {
        listSessions: async () => {
          throw new Error('host exploded')
        },
      },
      agentPresets: { list: async () => [{ id: 'p1' }] },
      tools: { schemas: () => [] },
    },
    siblings: {
      'usage.summary': () => {
        throw new Error('usage blocked')
      },
    },
  })
  const summary = await createOverviewModule(core).methods['overview.summary']()
  assert.equal(summary.counts.sessions.available, false)
  assert.ok(summary.counts.sessions.hint.includes('host exploded'))
  assert.equal(summary.counts.presets.available, true)
  assert.equal(summary.counts.presets.value, 1)
  assert.equal(summary.counts.tools.value, 0)
  assert.equal(summary.usageToday.available, false)
})

test('overview: short summary counts module states', async (t) => {
  const home = await makeTempHome(t)
  const core = buildCore({
    home,
    modules: [
      { id: 'a', state: 'FULL', titleKey: 'nav.a', detail: '', methods: [] },
      { id: 'b', state: 'BLOCKED', titleKey: 'nav.b', detail: 'x', methods: [] },
      { id: 'c', state: 'PARTIAL', titleKey: 'nav.c', detail: 'y', methods: [] },
    ],
  })
  const short = await createOverviewModule(core).methods['overview.summary.short']()
  assert.deepEqual(short, { blocked: 1, partial: 1, total: 3 })
})
