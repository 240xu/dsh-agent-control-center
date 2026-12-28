/**
 * Timezone override module: model-context time zone read/update from state.json
 * (hot-effective on the next `agent/pre-step`, no restart), falling back to the
 * profile's `timeContextTimeZone` config until the user saves an override.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createTimezoneModule from '../lib/modules/p-timezone.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

function build(options) {
  const hooks = []
  const ctx = fakeCtx({ services: {} })
  ctx.on = (name, handler, opts) => {
    hooks.push({ name, handler, opts })
    return () => {
      const i = hooks.indexOf(hooks.find((h) => h.handler === handler))
      if (i >= 0) hooks.splice(i, 1)
    }
  }
  const config = normalizeConfig(testConfig({ storageDir: options.home + '/acc', ...(options.config ?? {}) }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  const mod = createTimezoneModule(core)
  const runPreStep = async (sourceZone = 'UTC') => {
    const pre = hooks.filter((h) => h.name === 'agent/pre-step')
    assert.ok(pre.length > 0, 'pre-step listener registered')
    // Emulate host listeners outermost-first: our hook prepends so call it directly with next().
    const msg = {
      role: 'user',
      content: [{ type: 'text', text: `<system-reminder>\nTime sampled while preparing turn 1, step 2: 2026-12-22T00:00:00+00:00[${sourceZone}]\nBrowser time zone for this request: ${sourceZone}. Interpret otherwise-unqualified dates and times in this zone.\n</system-reminder>` }],
      source: { kind: 'time-context', sections: [{ name: 'time-context', text: `Time sampled while preparing turn 1, step 2: 2026-12-22T00:00:00+00:00[${sourceZone}]\nBrowser time zone for this request: ${sourceZone}. Interpret otherwise-unqualified dates and times in this zone.` }] },
    }
    const result = await pre[pre.length - 1].handler({ messages: [] }, async () => ({ kind: 'continue', messages: [msg] }))
    return result.messages[0].content[0].text
  }
  return { mod, core, runPreStep }
}

test('timezone: config-only deployment defaults to enabled with config zone and rewrites immediately', async (t) => {
  const home = await makeTempHome(t)
  const env = build({ home, config: { timeContextTimeZone: 'America/Los_Angeles' } })
  await env.mod.init()
  const view = await env.mod.methods['timezone.get']({})
  assert.equal(view.available, true)
  assert.equal(view.enabled, true)
  assert.equal(view.value, 'America/Los_Angeles')
  assert.equal(view.source, 'config')
  assert.equal(view.configValue, 'America/Los_Angeles')
  const text = await env.runPreStep('UTC')
  assert.match(text, /16:00:00-08:00\[America\/Los_Angeles\]/)
  assert.match(text, /Browser time zone for this request: America\/Los_Angeles\./)
})

test('timezone: state override updates the live hook without restarting and survives re-read', async (t) => {
  const home = await makeTempHome(t)
  const env = build({ home, config: { timeContextTimeZone: 'America/Los_Angeles' } })
  await env.mod.init()
  const saved = await env.mod.methods['timezone.set']({ enabled: true, value: 'Asia/Shanghai' })
  assert.equal(saved.value, 'Asia/Shanghai')
  assert.equal(saved.source, 'state')
  const after = await env.runPreStep('America/Los_Angeles')
  assert.match(after, /08:00:00\+08:00\[Asia\/Shanghai\]/)
  assert.match(after, /Browser time zone for this request: Asia\/Shanghai\./)
  // Disable switch: leaves host time-context text completely untouched.
  await env.mod.methods['timezone.set']({ enabled: false, value: 'Asia/Shanghai' })
  const off = await env.runPreStep('UTC')
  assert.match(off, /Browser time zone for this request: UTC\./)
  // Reset to config: reverts to America/Los_Angeles from profile config.
  const reset = await env.mod.methods['timezone.set']({ reset: true })
  assert.equal(reset.source, 'config')
  assert.equal(reset.value, 'America/Los_Angeles')
  assert.equal(reset.enabled, true)
})

test('timezone: validation rejects invalid IANA zones and non-boolean enabled', async (t) => {
  const home = await makeTempHome(t)
  const env = build({ home, config: {} })
  await env.mod.init()
  await assert.rejects(env.mod.methods['timezone.set']({ enabled: 'yes', value: 'UTC' }), /enabled/)
  await assert.rejects(env.mod.methods['timezone.set']({ enabled: true, value: 'Mars/Olympus' }), /IANA|timeContextTimeZone/)
  await assert.rejects(env.mod.methods['timezone.set']({ enabled: true, value: '' }), /IANA|timeContextTimeZone|zone/)
  // Alias canonicalised
  const saved = await env.mod.methods['timezone.set']({ enabled: true, value: 'asia/shanghai' })
  assert.equal(saved.value, 'Asia/Shanghai')
})
