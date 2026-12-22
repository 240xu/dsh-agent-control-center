import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { normalizeConfig } from '../lib/core/index.js'
import { canonicalZone, formatTimestamp, installTimeContextOverride, rewriteTimeContextMessage, rewriteTimeContextText } from '../lib/core/time-context.js'

test('time-context: canonicalZone resolves aliases and rejects unknown zones', () => {
  assert.equal(canonicalZone('utc'), 'UTC')
  assert.equal(canonicalZone('America/Los_Angeles'), 'America/Los_Angeles')
  assert.throws(() => canonicalZone('Not/AZone'), /timeContextTimeZone/)
  assert.throws(() => canonicalZone(''), /timeContextTimeZone/)
})

test('time-context: config canonicalizes timeContextTimeZone and defaults to off', () => {
  assert.equal(normalizeConfig({}).timeContextTimeZone, '')
  assert.equal(normalizeConfig({ timeContextTimeZone: 'utc' }).timeContextTimeZone, 'UTC')
  assert.throws(() => normalizeConfig({ timeContextTimeZone: 5 }), /timeContextTimeZone/)
  assert.throws(() => normalizeConfig({ timeContextTimeZone: 'Nope/Nope' }), /timeContextTimeZone/)
})

test('time-context: formatTimestamp keeps the instant in the target zone', () => {
  const instant = Date.parse('2026-12-22T08:12:53+08:00')
  assert.equal(formatTimestamp(instant, 'UTC'), '2026-12-22T00:12:53+00:00[UTC]')
  assert.equal(formatTimestamp(instant, 'America/Los_Angeles'), '2026-12-21T16:12:53-08:00[America/Los_Angeles]')
})

test('time-context: rewrite replaces both the timestamp zone and the browser zone line', () => {
  const input = [
    'Time sampled while preparing turn 4, step 9: 2026-12-22T08:12:53+08:00[Asia/Shanghai]',
    'Browser time zone for this request: Asia/Shanghai. Interpret otherwise-unqualified dates and times in this zone.',
    'Elapsed since the preceding step context: 10m 10s.',
  ].join('\n')
  assert.equal(rewriteTimeContextText(input, 'UTC'), [
    'Time sampled while preparing turn 4, step 9: 2026-12-22T00:12:53+00:00[UTC]',
    'Browser time zone for this request: UTC. Interpret otherwise-unqualified dates and times in this zone.',
    'Elapsed since the preceding step context: 10m 10s.',
  ].join('\n'))
  // Missing/mixed browser zone policy is replaced too.
  const mixed = [
    'Time sampled while preparing turn 2, step 1: 2026-12-21T23:00:00+08:00[Asia/Shanghai]',
    'Browser time zone for this request: mixed ["Asia/Shanghai","America/Los_Angeles"]. Ask the user to clarify otherwise-unqualified dates and times.',
    'Elapsed since the preceding model-visible message: unavailable.',
  ].join('\n')
  const la = rewriteTimeContextText(mixed, 'America/Los_Angeles')
  assert.match(la, /2026-12-21T07:00:00-08:00\[America\/Los_Angeles\]/)
  assert.match(la, /Browser time zone for this request: America\/Los_Angeles\. Interpret/)
  assert.equal(rewriteTimeContextText('free text', 'UTC'), 'free text')
})

test('time-context: message rewrite keeps id/role/source kind and both text sites', () => {
  const inner = 'Time sampled while preparing turn 1, step 1: 2026-12-22T08:12:53+08:00[Asia/Shanghai]\nBrowser time zone for this request: Asia/Shanghai. Interpret otherwise-unqualified dates and times in this zone.\nElapsed since the preceding model-visible message: unavailable.'
  const message = {
    id: 'm-1',
    role: 'user',
    content: [{ type: 'text', text: `<system-reminder>\n${inner}\n</system-reminder>` }],
    source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text: inner }] },
  }
  const next = rewriteTimeContextMessage(message, 'UTC')
  assert.notEqual(next, message)
  assert.equal(next.id, 'm-1')
  assert.equal(next.role, 'user')
  assert.equal(next.source.kind, 'time-context')
  assert.equal(next.source.sections[0].text.includes('Asia/Shanghai'), false)
  assert.equal(next.source.sections[0].text.includes('2026-12-22T00:12:53+00:00[UTC]'), true)
  assert.equal(next.content[0].text, `<system-reminder>\n${next.source.sections[0].text}\n</system-reminder>`)
  const user = { ...message, source: { kind: 'user' } }
  assert.equal(rewriteTimeContextMessage(user, 'UTC'), user)
})

/** Installed DSH host tree, for the listener-order integration; skipped when absent. */
function hostRoot() {
  const candidates = [
    process.env.DSH_INSTALL_DIR ? path.resolve(process.env.DSH_INSTALL_DIR, '..') : null,
    '/opt/dsh-0300rc/node_modules/@deepseek-ai',
  ].filter(Boolean)
  return candidates.find((dir) => existsSync(path.join(dir, 'cordis', 'lib', 'index.js')) && existsSync(path.join(dir, 'dsh-time-context', 'lib', 'index.js'))) ?? null
}
const host = hostRoot()
const skip = host === null ? 'no installed DSH host tree on this machine' : false

async function loadHost() {
  const [{ Context }, timeContext] = await Promise.all([
    import(pathToFileURL(path.join(host, 'cordis', 'lib', 'index.js')).href),
    import(pathToFileURL(path.join(host, 'dsh-time-context', 'lib', 'index.js')).href),
  ])
  return { Context, timeContext }
}

function makeRoot(Context) {
  const root = new Context()
  root.provide('agents', {})
  root.provide('sessionProjections', {
    register() {
      return Promise.resolve({ stateOf: () => ({ lastMessageTime: null, lastInjectionTime: null, lastTurnInjectionTime: null, browserTurn: null, browserTimeZones: [] }) })
    },
  })
  return root
}

const payload = () => ({ agent: { session: {} }, turn: 4, step: 2, signal: new AbortController().signal })
const runPreStep = (root) => root.waterfall('agent/pre-step', payload(), () => Promise.resolve({ kind: 'enter', messages: [] }))

test('time-context: hook rewrites the host message when time-context registered first', { skip }, async () => {
  const { Context, timeContext } = await loadHost()
  const root = makeRoot(Context)
  await timeContext.apply(root.extend({}), { refreshIntervalMs: 0 })
  installTimeContextOverride(root, 'UTC')
  const decision = await runPreStep(root)
  const message = decision.messages.find((entry) => entry.source?.kind === 'time-context')
  assert.ok(message)
  assert.match(message.content[0].text, /\[UTC\]/)
  assert.doesNotMatch(message.content[0].text, /Asia\/Shanghai/)
  assert.match(message.content[0].text, /Browser time zone for this request: UTC\. Interpret/)
})

test('time-context: agent/created re-registration wins when the host listener registered later', { skip }, async () => {
  const { Context, timeContext } = await loadHost()
  const root = makeRoot(Context)
  installTimeContextOverride(root, 'America/Los_Angeles')
  await timeContext.apply(root.extend({}), { refreshIntervalMs: 0 })
  await root.serial('agent/created', { agent: { id: 'agent-1' } })
  const decision = await runPreStep(root)
  const message = decision.messages.find((entry) => entry.source?.kind === 'time-context')
  assert.ok(message)
  assert.match(message.content[0].text, /America\/Los_Angeles/)
  assert.doesNotMatch(message.content[0].text, /Asia\/Shanghai/)
})
