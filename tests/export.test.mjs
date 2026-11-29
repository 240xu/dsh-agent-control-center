/**
 * Module K (session export) contract: an export is built event by event inside
 * a byte budget, never contains half an event, never invents content for an
 * unknown event type, and degrades to `{available:false, reason}` when the
 * host cannot read a session. Nothing here writes, deletes or archives.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createExportModule from '../lib/modules/k-export.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const NOW = 1_800_000_000_000

/** @param {{ home: string, services?: Record<string, unknown>, sessions?: any[] }} options */
function build(options) {
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(options.home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  core.registry = {
    list: () => [],
    dispatch: async (method) => {
      if (method !== 'sessions.list') {
        const error = new Error(`未知方法：${method}`)
        error.code = 'not_found'
        throw error
      }
      const rows = options.sessions ?? []
      return { available: true, total: rows.length, items: rows, page: 1, limit: 500 }
    },
  }
  const mod = createExportModule(core)
  return { core, mod }
}

/** One recorded session with the event types the exporter understands. */
function events() {
  return [
    { seq: 1, time: NOW, type: 'turn/start', data: {} },
    {
      seq: 2,
      time: NOW + 10,
      type: 'user/message',
      data: { content: [{ type: 'text', text: '请把构建修好' }], source: { kind: 'user' } },
    },
    {
      seq: 3,
      time: NOW + 20,
      type: 'user/message',
      data: { content: [{ type: 'text', text: '<system-reminder>instructions</system-reminder>' }], source: { kind: 'agent-instructions', baseline: true } },
    },
    {
      seq: 4,
      time: NOW + 30,
      type: 'assistant/message',
      data: {
        content: [{ type: 'text', text: '看一下日志 ```js\nconst a = 1\n```' }],
        usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0 },
      },
    },
    { seq: 5, time: NOW + 40, type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{"command":"pnpm test"}' } },
    { seq: 6, time: NOW + 50, type: 'tool/result', data: { message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'boom' }] } } },
    { seq: 7, time: NOW + 60, type: 'turn/end', data: {} },
    { seq: 8, time: NOW + 70, type: 'internal/counter', data: { value: 1 } },
  ]
}

/** @param {any[]} list */
function sessionQuery(list) {
  return {
    readSession: async () => ({ events: list, inheritedEventCount: 0 }),
  }
}

test('export: markdown export renders the timeline, usage and escaped fences', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({
    home,
    services: { sessionQuery: sessionQuery(events()) },
    sessions: [{ id: 's1', title: '构建修复', cwd: '/work/proj', createdAt: NOW, updatedAt: NOW + 60, eventCount: 8 }],
  })
  const result = await mod.methods['export.session']({ id: 's1', format: 'markdown' })
  assert.equal(result.available, true)
  assert.equal(result.format, 'markdown')
  assert.equal(result.truncated, false)
  assert.match(result.text, /^# 构建修复$/m)
  assert.match(result.text, /## User · /)
  assert.match(result.text, /请把构建修好/)
  assert.match(result.text, /## Assistant · /)
  // Nested ``` must not break the surrounding Markdown: the body is escaped.
  assert.equal(result.text.includes('```js\nconst a = 1'), false)
  assert.match(result.text, /`​``js/)
  assert.match(result.text, /### Tool call: bash/)
  assert.match(result.text, /Result \(error\)/)
  assert.match(result.text, /Token usage/)
  assert.match(result.text, /Turn ended/)
})

test('export: json export carries a version and only normalized events', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, services: { sessionQuery: sessionQuery(events()) }, sessions: [{ id: 's1', title: null }] })
  const result = await mod.methods['export.session']({ id: 's1', format: 'json' })
  const parsed = JSON.parse(result.text)
  assert.equal(parsed.version, 1)
  assert.equal(parsed.session.id, 's1')
  assert.equal(Array.isArray(parsed.events), true)
  // The unknown event type is dropped instead of being invented as content.
  assert.equal(parsed.events.some((/** @type {any} */ row) => row.type === 'internal/counter'), false)
  assert.equal(parsed.events.length, 7)
  /** @type {any} */
  const assistant = parsed.events.find((/** @type {any} */ row) => row.type === 'assistant/message')
  assert.deepEqual(assistant.usage, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 0 })
})

test('export: an exact byte budget stops before the event that would overflow', async (t) => {
  const home = await makeTempHome(t)
  const list = events()
  const { mod } = build({ home, services: { sessionQuery: sessionQuery(list) }, sessions: [] })
  const full = await mod.methods['export.session']({ id: 's1', format: 'json', maxBytes: 1024 * 1024 })
  assert.equal(full.truncated, false)
  const total = full.totalBytes
  assert.ok(total > 200, 'the fixture must be worth truncating')

  // A budget just under the full size must drop at least one whole event.
  const small = await mod.methods['export.session']({ id: 's1', format: 'json', maxBytes: Math.max(1024, total - 40) })
  assert.equal(small.truncated, true)
  assert.ok(small.omittedEvents >= 1)
  assert.ok(small.bytes <= Math.max(1024, total - 40), 'the response stays inside the budget')
  assert.equal(JSON.parse(small.text).events.length, 7 - small.omittedEvents)
  assert.ok(small.warnings.length > 0)
})

test('export: includeToolResults=false drops result bodies but keeps the call', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, services: { sessionQuery: sessionQuery(events()) }, sessions: [] })
  const result = await mod.methods['export.session']({ id: 's1', format: 'markdown', includeToolResults: false })
  assert.match(result.text, /### Tool call: bash/)
  assert.equal(/Result \(error\)/.test(result.text), false)
  assert.match(result.text, /Tool results are omitted/)
})

test('export: summary counts events and estimates both formats', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({
    home,
    services: { sessionQuery: sessionQuery(events()) },
    sessions: [{ id: 's1', title: '构建修复', eventCount: 8 }],
  })
  const summary = await mod.methods['export.summary']({ id: 's1' })
  assert.equal(summary.available, true)
  assert.equal(summary.counts.events, 8)
  assert.equal(summary.counts.userMessages, 2)
  assert.equal(summary.counts.assistantMessages, 1)
  assert.equal(summary.counts.toolCalls, 1)
  assert.equal(summary.counts.toolResults, 1)
  assert.equal(summary.counts.toolErrors, 1)
  assert.ok(summary.estimatedBytes.markdown > 0)
  assert.ok(summary.estimatedBytes.json > 0)
  assert.equal(summary.source, 'plugin')
  assert.equal(summary.warnings.length, 1)
})

test('export: a host without readSession degrades instead of throwing', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, services: { sessionQuery: { listSessions: async () => [] } }, sessions: [] })
  const probe = mod.probe()
  assert.equal(probe.state, 'BLOCKED')
  for (const method of ['export.summary', 'export.session']) {
    const result = await mod.methods[method]({ id: 's1' })
    assert.equal(result.available, false)
    assert.equal(typeof result.reason, 'string')
  }
  const listed = await mod.methods['export.sessions']({})
  assert.equal(listed.available, true)
})

test('export: an unreadable session reports the host error instead of an empty export', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({
    home,
    services: { sessionQuery: { readSession: async () => { throw new Error('ENOENT: log missing') } } },
    sessions: [],
  })
  const result = await mod.methods['export.session']({ id: 'missing', format: 'markdown' })
  assert.equal(result.available, false)
  assert.match(result.hint, /log missing/)
})

test('export: unknown formats and out-of-range budgets are rejected', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, services: { sessionQuery: sessionQuery(events()) }, sessions: [] })
  await assert.rejects(
    () => mod.methods['export.session']({ id: 's1', format: 'pdf' }),
    (error) => error.code === 'bad_request',
  )
  // Out-of-range budgets fail loud instead of being silently clamped.
  await assert.rejects(
    () => mod.methods['export.session']({ id: 's1', format: 'json', maxBytes: 10 * 1024 * 1024 }),
    (error) => error.code === 'bad_request',
  )
  const smallest = await mod.methods['export.session']({ id: 's1', format: 'json', maxBytes: 1024 })
  assert.equal(smallest.limits.maxBytes, 1024)
})

test('export: the sessions list is newest-first and bounded', async (t) => {
  const home = await makeTempHome(t)
  const rows = Array.from({ length: 3 }, (_, index) => ({ id: `s${index}`, title: `会话 ${index}`, updatedAt: NOW - index, eventCount: 3, archived: index === 2 }))
  const { mod } = build({ home, services: { sessionQuery: sessionQuery(events()) }, sessions: rows })
  const listed = await mod.methods['export.sessions']({ limit: 2 })
  assert.equal(listed.available, true)
  assert.equal(listed.items.length, 2)
  assert.equal(listed.total, 3)
  assert.equal(listed.items[1].archived, false)
})

test('export: diagnostics report the read-only policy and limits', async (t) => {
  const home = await makeTempHome(t)
  const { mod } = build({ home, services: { sessionQuery: sessionQuery(events()) }, sessions: [] })
  const diagnostics = await mod.methods['export.diagnostics']()
  assert.deepEqual(diagnostics.formats, ['markdown', 'json'])
  assert.equal(diagnostics.limits.defaultBytes, 256 * 1024)
  assert.equal(diagnostics.limits.maxBytes, 1024 * 1024)
  assert.equal(diagnostics.policy.readOnly, true)
  assert.equal(diagnostics.policy.deletesSessions, false)
  assert.equal(diagnostics.policy.writesSessionLog, false)
  assert.equal(diagnostics.source, 'plugin')
})

test('export: every method is namespaced and the module declares its requirement', async () => {
  const mod = createExportModule({
    util: { paramsObject: (value) => value },
    errors: {},
    log: {},
    storage: { root: '/tmp/unused' },
    config: {},
    ctx: { get: () => undefined },
    registry: { dispatch: async () => ({}) },
  })
  assert.equal(mod.id, 'export')
  assert.equal(mod.order, 110)
  assert.deepEqual(mod.requires, ['sessionQuery'])
  for (const name of Object.keys(mod.methods)) assert.match(name, /^export\./)
})
