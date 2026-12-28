import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createPrefsModule from '../lib/modules/q-prefs.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

function build(home) {
  const config = normalizeConfig(testConfig({ storageDir: `${home}/acc`, usageRetentionDays: 180 }))
  const core = createCore({ ctx: fakeCtx({ services: {} }), config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  const mod = createPrefsModule(core)
  return { core, mod }
}

test('prefs: overrides persist in state.json and apply immediately through the config proxy', async (t) => {
  const home = await makeTempHome(t)
  const { core, mod } = build(home)
  await mod.init()
  const before = await mod.methods['prefs.get']({})
  assert.equal(before.available, true)
  assert.equal(before.fields.usageRetentionDays.value, 180)
  assert.equal(before.fields.usageRetentionDays.source, 'config')
  assert.equal(core.config.usageRetentionDays, 180)

  const saved = await mod.methods['prefs.set']({ entries: { usageRetentionDays: 365, quotaAutoDetect: false, usageOffPeakRatio: 0.4, remoteProxy: 'http://127.0.0.1:1091' } })
  assert.equal(saved.fields.usageRetentionDays.value, 365)
  assert.equal(saved.fields.usageRetentionDays.source, 'state')
  assert.equal(core.config.usageRetentionDays, 365)
  assert.equal(core.config.quotaAutoDetect, false)
  assert.equal(core.config.usageOffPeakRatio, 0.4)
  assert.equal(core.config.remoteProxy, 'http://127.0.0.1:1091')
  // Persisted on disk
  const raw = await core.storage.readState()
  assert.equal(raw.settings.configOverrides.usageRetentionDays, 365)

  // Invalid values are rejected atomically (nothing partially saved).
  await assert.rejects(mod.methods['prefs.set']({ entries: { usageRetentionDays: 3 } }), /usageRetentionDays/)
  assert.equal(core.config.usageRetentionDays, 365, 'failed batch leaves previous override intact')

  // Reset restores config value.
  const reset = await mod.methods['prefs.set']({ reset: ['usageRetentionDays'] })
  assert.equal(reset.fields.usageRetentionDays.value, 180)
  assert.equal(reset.fields.usageRetentionDays.hasOverride, false)
  assert.equal(core.config.usageRetentionDays, 180)
})

test('prefs: only whitelisted fields are editable and cacheTtlMs is validated', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build(home)
  await assert.rejects(mod.methods['prefs.set']({ entries: { enabled: false } }), /字段不可/)
  await assert.rejects(mod.methods['prefs.set']({ entries: { storageDir: '/tmp/evil' } }), /字段不可/)
  await assert.rejects(mod.methods['prefs.set']({ entries: { quotaProxy: 'socks5://bad' } }), /http/)
  const ok = await mod.methods['prefs.set']({ entries: { cacheTtlMs: 0 } })
  assert.equal(ok.fields.cacheTtlMs.value, 0)
})

test('prefs: quotaProviders apiKey is redacted on read and preserved when unchanged', async (t) => {
  const home = await makeTempHome(t)
  const { mod, core } = build(home)
  await mod.init()
  await mod.methods['prefs.set']({
    entries: { quotaProviders: [{ id: 'ds1', flavor: 'deepseek', apiKey: 'sk-super-secret-123' }] },
  })
  const view = await mod.methods['prefs.get']({})
  assert.equal(view.fields.quotaProviders.value[0].apiKey, '[redacted]', 'plain API key is never returned to the browser')
  assert.equal(view.overrides.quotaProviders[0].apiKey, '[redacted]')

  // Saving with the redacted marker keeps the real key in storage.
  await mod.methods['prefs.set']({ entries: { quotaProviders: view.fields.quotaProviders.value } })
  const rawState = await core.storage.readState()
  assert.equal(rawState.settings.configOverrides.quotaProviders[0].apiKey, 'sk-super-secret-123')
  assert.equal(core.config.quotaProviders[0].apiKey, 'sk-super-secret-123')
})
