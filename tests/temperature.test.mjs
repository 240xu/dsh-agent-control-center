import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createTemperature, { TEMPERATURE_DEFAULT, TEMPERATURE_MAX, TEMPERATURE_MIN, TEMPERATURE_PRESETS, TEMPERATURE_STEP } from '../lib/modules/o-temperature.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

async function setup(t, { captureHooks = false } = {}) {
  const home = await makeTempHome(t)
  const ctx = fakeCtx({ services: {} })
  const hooks = []
  if (captureHooks) {
    ctx.on = (event, handler, options) => {
      hooks.push({ event, handler, options })
      return () => { const index = hooks.findIndex((entry) => entry.handler === handler); if (index >= 0) hooks.splice(index, 1) }
    }
  }
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  await core.storage.ensureLayout()
  const module = createTemperature(core)
  await module.init()
  return { home, ctx, core, module, hooks }
}

test('temperature: defaults are disabled with the default value and advertised range', async (t) => {
  const { module } = await setup(t)
  const view = await module.methods['temperature.get']({})
  assert.equal(view.enabled, false)
  assert.equal(view.value, TEMPERATURE_DEFAULT)
  assert.equal(view.min, TEMPERATURE_MIN)
  assert.equal(view.max, TEMPERATURE_MAX)
  assert.equal(view.step, TEMPERATURE_STEP)
  assert.deepEqual(view.presets, [...TEMPERATURE_PRESETS])
  assert.deepEqual(await module.methods['temperature.summary']({}), { available: true, enabled: false, value: TEMPERATURE_DEFAULT })
})

test('temperature: set persists to state.json and get reads it back', async (t) => {
  const { module, core } = await setup(t)
  assert.deepEqual(await module.methods['temperature.set']({ enabled: true, value: 1.25 }), { enabled: true, value: 1.25 })
  // A fresh module instance reads the persisted settings rather than an in-memory copy.
  const fresh = createTemperature(core)
  const view = await fresh.methods['temperature.get']({})
  assert.equal(view.enabled, true)
  assert.equal(view.value, 1.25)
  const state = await core.storage.readState()
  assert.equal(state.settings.temperatureEnabled, true)
  assert.equal(state.settings.temperature, 1.25)
})

test('temperature: set rejects wrong types, out-of-range values and non-step values', async (t) => {
  const { module } = await setup(t)
  for (const params of [
    null,
    {},
    { enabled: 'yes', value: 0.5 },
    { enabled: true },
    { enabled: true, value: -0.1 },
    { enabled: true, value: 2.01 },
    { enabled: true, value: 0.33 },
    { enabled: true, value: Number.NaN },
  ]) {
    await assert.rejects(() => module.methods['temperature.set'](params), (error) => {
      assert.equal(error.status, 400)
      return true
    })
  }
  // Validation failed before persisting anything.
  assert.deepEqual(await module.methods['temperature.get']({}), {
    enabled: false, value: TEMPERATURE_DEFAULT, min: TEMPERATURE_MIN, max: TEMPERATURE_MAX, step: TEMPERATURE_STEP, presets: [...TEMPERATURE_PRESETS],
  })
})

test('temperature: agent/request hook applies its own value and leaves foreign temperatures untouched', async (t) => {
  const { module, hooks } = await setup(t, { captureHooks: true })
  assert.equal(hooks.length, 1)
  assert.equal(hooks[0].event, 'agent/request')
  assert.deepEqual(hooks[0].options, { global: true })
  const hook = hooks[0].handler
  const signal = new AbortController().signal
  // Disabled: a temperature the module did not apply passes through untouched.
  const foreign = { provider: 'p', model: 'm', temperature: 0.3, maxTokens: 10 }
  assert.equal(await hook({ signal }, () => Promise.resolve(foreign)), foreign)
  // Disabled with no temperature: the config passes through untouched.
  const seed = { provider: 'p', model: 'm' }
  assert.equal(await hook({ signal }, () => Promise.resolve(seed)), seed)
  // Enabled: the configured value replaces whatever was proposed.
  await module.methods['temperature.set']({ enabled: true, value: 1.3 })
  assert.deepEqual(await hook({ signal }, () => Promise.resolve({ provider: 'p', model: 'm' })), { provider: 'p', model: 'm', temperature: 1.3 })
  assert.deepEqual(await hook({ signal }, () => Promise.resolve({ provider: 'p', model: 'm', temperature: 0.1 })), { provider: 'p', model: 'm', temperature: 1.3 })
  // Toggling back off removes only the value this module applied; other values
  // stay exactly as another source proposed them.
  await module.methods['temperature.set']({ enabled: false, value: 1.3 })
  assert.deepEqual(await hook({ signal }, () => Promise.resolve({ provider: 'p', model: 'm', temperature: 1.3 })), { provider: 'p', model: 'm' })
  const untouched = { provider: 'p', model: 'm', temperature: 0.3 }
  assert.equal(await hook({ signal }, () => Promise.resolve(untouched)), untouched)
  // An aborted request is left exactly as proposed.
  const aborted = new AbortController(); aborted.abort()
  const proposed = { provider: 'p', model: 'm', temperature: 0.1 }
  assert.equal(await hook({ signal: aborted.signal }, () => Promise.resolve(proposed)), proposed)
})

test('temperature: init tolerates a context without an event bus', async (t) => {
  const home = await makeTempHome(t)
  const ctx = fakeCtx({ services: {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  const module = createTemperature(core)
  await assert.doesNotReject(() => module.init())
  assert.deepEqual(await module.probe(), { state: 'FULL', detail: '' })
})
