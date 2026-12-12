/**
 * Recovery module contract: interruption detection is event-semantic and strictly
 * read-only. Synthetic event sequences cover the host's real crash-repair shapes
 * (`TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`, `turn/end { kind:'interrupted' }`)
 * so no test touches a real session.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createRecoveryModule from '../lib/modules/i-recovery.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const T0 = 1_795_000_000_000

/** @param {number} ms @returns {Promise<void>} */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** @param {string} type @param {number} seq @param {object} data @param {object} [extra] */
function ev(type, seq, data, extra = {}) {
  return { type, seq, time: T0 + seq * 100, data, ...extra }
}

/** @param {number} seq @param {string} text */
function userMessage(seq, text) {
  return ev('user/message', seq, {
    id: `user-${seq}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
}

/** @param {number} seq @param {string} [text] */
function injectedUserMessage(seq, text) {
  return ev('user/message', seq, {
    id: `inject-${seq}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'agent-instructions', form: 'instructions' },
  }, { surfaceOp: 'append' })
}

/** @param {number} seq @param {number} turn @param {number} step */
function turnStart(seq, turn = 1) {
  return ev('turn/start', seq, { turn })
}

/** @param {number} seq @param {number} turn */
function turnEnd(seq, turn = 1, kind = 'completed', code) {
  return ev('turn/end', seq, { turn, reason: code === undefined ? { kind } : { kind, error: { code } } })
}

/**
 * The turn end the host actually writes when the runtime is torn down mid-turn:
 * `{kind: 'aborted', reason: {kind: 'disposed'}}`.
 * @param {number} seq @param {number} [turn]
 */
function turnEndDisposed(seq, turn = 1) {
  return ev('turn/end', seq, { turn, reason: { kind: 'aborted', reason: { kind: 'disposed' } } })
}

/** @param {number} seq @param {number} turn @param {number} step */
function stepStart(seq, turn = 1, step = 1) {
  return ev('step/start', seq, { turn, step })
}

/** @param {number} seq @param {number} turn @param {number} step */
function stepEnd(seq, turn = 1, step = 1) {
  return ev('step/end', seq, { turn, step })
}

/** @param {number} seq @param {number} turn @param {number} step @param {string} callId @param {string} name */
function assistantToolCall(seq, turn, step, callId, name) {
  return ev('assistant/message', seq, {
    turn,
    step,
    message: {
      id: `assistant-${seq}`,
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name, arguments: '{}' }],
      source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
}

/** @param {number} seq @param {number} turn @param {number} step @param {string} callId @param {string} name */
function toolCall(seq, turn, step, callId, name) {
  return ev('tool/call', seq, { turn, step, callId, name, arguments: '{}' })
}

/** @param {number} seq @param {number} turn @param {number} step @param {string} callId @param {boolean} [isError] */
function toolResult(seq, turn, step, callId, isError = false) {
  return ev('tool/result', seq, {
    turn,
    step,
    message: {
      id: `result-${seq}`,
      role: 'tool',
      toolCallId: callId,
      isError,
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text: isError ? 'tool failed' : 'tool ok' }],
    },
  }, { surfaceOp: 'append', sourceEventSeqs: [seq - 1] })
}

/** @param {number} seq @param {number} turn @param {number} step @param {string} callId @param {string} code */
function syntheticUnknownResult(seq, turn, step, callId, code = 'TOOL_OUTCOME_UNKNOWN') {
  return ev('tool/result', seq, {
    turn,
    step,
    message: {
      id: `interrupted-tool-result-${callId}-${seq}`,
      role: 'tool',
      toolCallId: callId,
      isError: true,
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text: 'The tool call was interrupted ... outcome is unknown.' }],
    },
    error: { name: code === 'TOOL_NOT_STARTED' ? 'ToolNotStartedError' : 'ToolOutcomeUnknownError', code },
  }, { surfaceOp: 'append', sourceEventSeqs: [seq - 1] })
}

/** @param {number} seq @param {string} title */
function titleEvent(seq, title) {
  return ev('session/title', seq, { title, messageSeqs: [], source: { kind: 'fallback' } })
}

/** @param {string} id @param {Record<string, unknown>} [extra] */
function header(id, extra = {}) {
  return { id, createdAt: T0, ...extra }
}

/** @param {string} id @param {{ live?: boolean, persisted?: boolean, cwd?: string }} [options] */
function sessionRecord(id, options = {}) {
  return { header: header(id, options.cwd === undefined ? {} : { cwd: options.cwd }), live: options.live === true, persisted: options.persisted !== false }
}

/**
 * A fake `sessionQuery` with the two methods this module uses.
 * @param {Array<{ record: object, events: any[] }>} sessions
 * @param {{ readThrows?: Set<string>, listThrows?: boolean }} [options]
 */
function fakeSessionQuery(sessions, options = {}) {
  const byId = new Map(sessions.map((session) => [session.record.header.id, session]))
  return {
    async listSessions() {
      if (options.listThrows === true) throw new Error('session listing exploded')
      return sessions.map((session) => session.record)
    },
    async readSession(sessionId) {
      if (options.readThrows !== undefined && options.readThrows.has(sessionId)) {
        const error = new Error(`cannot read ${sessionId}`)
        error.code = 'SESSION_QUERY_CORRUPT_SESSION'
        throw error
      }
      const session = byId.get(sessionId)
      if (session === undefined) {
        const error = new Error(`missing ${sessionId}`)
        error.code = 'SESSION_QUERY_SESSION_NOT_FOUND'
        throw error
      }
      return { session: session.record.header, inheritedEventCount: 0, events: session.events }
    },
  }
}

/** A fake `agents` service exposing only the read-only liveness probe. */
function fakeAgents(statusById) {
  return {
    get(sessionId) {
      const status = statusById[sessionId]
      return status === undefined ? undefined : { status }
    },
  }
}

/**
 * @param {string} home
 * @param {Record<string, unknown>} services
 * @param {Record<string, unknown>} [configOverrides]
 */
/**
 * Build a module, run `init()` (which schedules the boot pass), and read back the
 * resume decisions the pass recorded.
 * @param {string} home
 * @param {Record<string, unknown>} services
 * @param {Record<string, unknown>} configOverrides
 */
async function bootModule(home, services, configOverrides = {}) {
  const built = await buildModule(home, services, { autoContinueFirstPassDelayMs: 0, ...configOverrides })
  await built.module.init()
  // Wait for the boot pass to record its decisions, not for the scan: the scan
  // exists before the pass and would end the wait too early.
  const started = Date.now()
  let status = null
  while (Date.now() - started < 5_000) {
    status = await built.module.methods['recovery.autoContinue.get']({})
    if (status.lastPass !== null && status.lastPass !== undefined) break
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const plan = status
  return {
    ...built,
    /** The decisions the boot pass wrote, as the page reads them. */
    async lastPass() {
      const status = await built.module.methods['recovery.autoContinue.get']({})
      const sessions = Object.values(status.records ?? {})
      return {
        decisions: sessions.map((row) => ({ sessionId: row.sessionId, code: row.status === 'continued' ? 'ready' : String(row.reason ?? '') })),
        counts: { continued: sessions.filter((row) => row.status === 'continued').length },
        plan,
      }
    },
  }
}

async function buildModule(home, services, configOverrides = {}) {
  const ctx = fakeCtx({ services })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc'), ...configOverrides }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  return { core, module: createRecoveryModule(core) }
}

/** A fake `sessionQuery` that counts list/read calls and reports lease releases. */
function countedSessionQuery(sessions, options = {}) {
  const counts = { listSessions: 0, readSession: 0, observeSession: 0, dispose: 0, observeOptions: [] }
  const base = fakeSessionQuery(sessions, options)
  const byId = new Map(sessions.map((session) => [session.record.header.id, session]))
  const service = {
    async listSessions() {
      counts.listSessions += 1
      return base.listSessions()
    },
    async readSession(sessionId) {
      counts.readSession += 1
      return base.readSession(sessionId)
    },
  }
  if (options.observe === true) {
    service.observeSession = async (sessionId, observeOptions) => {
      counts.observeSession += 1
      counts.observeOptions.push(observeOptions)
      const session = byId.get(sessionId)
      return {
        header: session.record.header,
        events: session.events,
        [Symbol.dispose]() {
          counts.dispose += 1
        },
      }
    }
  }
  return { service, counts }
}

/**
 * Interrupted and completed sessions in one corpus. `interrupted` holds the
 * indexes whose final turn was interrupted; every other index completed.
 * @param {string} prefix
 * @param {number} total
 * @param {readonly number[]} interrupted
 */
function mixedSessions(prefix, total, interrupted) {
  const interruptedSet = new Set(interrupted)
  return Array.from({ length: total }, (_, index) => ({
    record: sessionRecord(`${prefix}-${index}`),
    events: interruptedSet.has(index)
      ? [turnStart(0), userMessage(1, `中断 ${index}`), stepStart(2), stepEnd(3), turnEnd(4, 1, 'interrupted')]
      : [turnStart(0), userMessage(1, `正常 ${index}`), stepStart(2), stepEnd(3), turnEnd(4, 1, 'completed')],
  }))
}

/** @param {any[]} events */
function eventsTime(events) {
  return new Date(events[events.length - 1].time).toISOString()
}

test('recovery: a balanced, completed final turn is not a candidate', async (t) => {
  const home = await makeTempHome(t)
  const events = [
    turnStart(0),
    userMessage(1, '请修一下构建'),
    stepStart(2),
    assistantToolCall(3, 1, 1, 'call_1', 'bash'),
    toolCall(4, 1, 1, 'call_1', 'bash'),
    toolResult(5, 1, 1, 'call_1'),
    stepEnd(6),
    turnEnd(7),
    titleEvent(8, '正常会话'),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-normal'), events }]),
    agents: fakeAgents({}),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.available, true)
  assert.equal(result.scanned, 1)
  assert.equal(result.candidateCount, 0)
  assert.deepEqual(result.candidates, [])
  assert.equal(result.capabilities.scan.available, true)
  assert.equal(result.capabilities.scan.method, 'readSession')
  assert.equal(result.policy.autoResume, false)
  assert.equal(result.policy.writesSessionLog, false)
  assert.equal(result.audit.recorded, true)
})

test('recovery: a missing turn/end is reported as a stalled live turn', async (t) => {
  const home = await makeTempHome(t)
  const events = [
    turnStart(0),
    userMessage(1, '继续'),
    stepStart(2),
    toolCall(3, 1, 1, 'call_2', 'edit'),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-open', { live: true }), events }]),
    agents: fakeAgents({ 's-open': 'idle' }),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.candidateCount, 1)
  const candidate = result.candidates[0]
  assert.equal(candidate.sessionId, 's-open')
  assert.equal(candidate.live, true)
  assert.equal(candidate.confidence, 'medium')
  assert.equal(candidate.recommendation, 'check-stalled-turn')
  assert.equal(candidate.interruptedAt, eventsTime(events))
  assert.equal(candidate.lastEvent.type, 'tool/call')
  assert.ok(candidate.signals.includes('turn-open'))
  assert.ok(candidate.signals.includes('step-open'))
  assert.deepEqual(candidate.tools, [{ name: 'edit', count: 1 }])
  assert.equal(candidate.toolsSource, 'pending')
  assert.equal(candidate.pendingCallCount, 1)
  assert.equal(candidate.lastUserMessage.text, '继续')
  assert.ok(candidate.evidence.some((item) => item.kind === 'turn-open' && item.type === 'turn/start'))
  assert.ok(candidate.evidence.some((item) => item.kind === 'tool-pending' && item.tool === 'edit'))
  assert.ok(candidate.suggestion.length > 0)
  assert.equal(result.active.length, 0)
})

test('recovery: a session whose Agent is running is active, not interrupted', async (t) => {
  const home = await makeTempHome(t)
  const events = [turnStart(0), userMessage(1, '跑一下测试'), stepStart(2)]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-live', { live: true }), events }]),
    agents: fakeAgents({ 's-live': 'running' }),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.candidateCount, 0)
  assert.equal(result.active.length, 1)
  assert.equal(result.active[0].sessionId, 's-live')
  assert.equal(result.active[0].status, 'running')
  assert.equal(result.active[0].turn, 1)
})

test('recovery: a missing Agent service leaves liveness unknown but still reports the open turn', async (t) => {
  const home = await makeTempHome(t)
  const events = [turnStart(0), userMessage(1, 'x'), stepStart(2)]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-unknown'), events }]),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.candidateCount, 1)
  assert.equal(result.candidates[0].liveness, 'unknown')
  assert.ok(result.candidates[0].signals.includes('turn-open'))
})

test('recovery: a host-repaired interrupted turn with TOOL_OUTCOME_UNKNOWN is reported', async (t) => {
  const home = await makeTempHome(t)
  const events = [
    turnStart(0),
    userMessage(1, '升级部署'),
    stepStart(2),
    assistantToolCall(3, 1, 1, 'call_x', 'bash'),
    toolCall(4, 1, 1, 'call_x', 'bash'),
    syntheticUnknownResult(5, 1, 1, 'call_x'),
    stepEnd(6),
    turnEnd(7, 1, 'interrupted'),
    titleEvent(8, '部署会话'),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-crashed', { persisted: true }), events }]),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.candidateCount, 1)
  const candidate = result.candidates[0]
  assert.equal(candidate.title, '部署会话')
  assert.equal(candidate.confidence, 'high')
  assert.equal(candidate.recommendation, 'continue-in-native-ui')
  assert.equal(candidate.lastTurnEndReason, 'interrupted')
  assert.equal(candidate.interruptedAt, eventsTime(events))
  assert.ok(candidate.signals.includes('turn-interrupted'))
  assert.ok(candidate.signals.includes('tool-outcome-unknown'))
  assert.equal(candidate.unknownCallCount, 1)
  assert.deepEqual(candidate.tools, [{ name: 'bash', count: 1 }])
  assert.equal(candidate.toolsSource, 'unknown-outcome')
  assert.ok(candidate.evidence.some((item) => item.kind === 'turn-interrupted' && item.seq === 7))
  const outcomeEvidence = candidate.evidence.find((item) => item.kind === 'tool-outcome-unknown')
  assert.equal(outcomeEvidence.seq, 5)
  assert.equal(outcomeEvidence.code, 'TOOL_OUTCOME_UNKNOWN')
  assert.ok(candidate.suggestion.includes('bash'))
  assert.ok(candidate.suggestion.includes('原生会话界面'))
})

test('recovery: TOOL_NOT_STARTED resolves the tool name from the assistant request', async (t) => {
  const home = await makeTempHome(t)
  const events = [
    turnStart(0),
    userMessage(1, '读文件'),
    stepStart(2),
    assistantToolCall(3, 1, 1, 'call_y', 'read'),
    syntheticUnknownResult(4, 1, 1, 'call_y', 'TOOL_NOT_STARTED'),
    stepEnd(5),
    turnEnd(6, 1, 'interrupted'),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-not-started'), events }]),
  })
  const result = await module.methods['recovery.scan']({})
  const candidate = result.candidates[0]
  assert.equal(candidate.unknownCallCount, 1)
  assert.deepEqual(candidate.tools, [{ name: 'read', count: 1 }])
  assert.ok(candidate.signals.includes('tool-not-started'))
  assert.equal(candidate.evidence.some((item) => item.kind === 'tool-not-started'), true)
})

test('recovery: forked closers are inherited history, never an interruption', async (t) => {
  const home = await makeTempHome(t)
  const events = [
    turnStart(0),
    userMessage(1, 'branch'),
    stepStart(2),
    assistantToolCall(3, 1, 1, 'call_f', 'bash'),
    toolCall(4, 1, 1, 'call_f', 'bash'),
    syntheticUnknownResult(5, 1, 1, 'call_f'),
    stepEnd(6),
    turnEnd(7, 1, 'forked'),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-fork'), events }]),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.candidateCount, 0)
})

test('recovery: an old repaired turn that was continued is not reported again', async (t) => {
  const home = await makeTempHome(t)
  const events = [
    // turn 1 crashed, repaired, then the session continued with a completed turn 2.
    turnStart(0, 1),
    userMessage(1, '第一次'),
    stepStart(2, 1, 1),
    assistantToolCall(3, 1, 1, 'call_old', 'bash'),
    toolCall(4, 1, 1, 'call_old', 'bash'),
    syntheticUnknownResult(5, 1, 1, 'call_old'),
    stepEnd(6, 1, 1),
    turnEnd(7, 1, 'interrupted'),
    turnStart(8, 2),
    userMessage(9, '继续'),
    stepStart(10, 2, 1),
    stepEnd(11, 2, 1),
    turnEnd(12, 2, 'completed'),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-continued'), events }]),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.candidateCount, 0)
})

test('recovery: unknown results inside the final turn are reported even without an interrupted close', async (t) => {
  const home = await makeTempHome(t)
  const events = [
    turnStart(0),
    userMessage(1, 'check'),
    stepStart(2),
    assistantToolCall(3, 1, 1, 'call_z', 'grep'),
    toolCall(4, 1, 1, 'call_z', 'grep'),
    syntheticUnknownResult(5, 1, 1, 'call_z'),
    stepEnd(6),
    turnEnd(7, 1, 'error'),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-error'), events }]),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.candidateCount, 1)
  assert.equal(result.candidates[0].recommendation, 'verify-tool-outcome')
  assert.equal(result.candidates[0].confidence, 'medium')
})

test('recovery: an empty session log is not a candidate', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-empty'), events: [] }]),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.scanned, 1)
  assert.equal(result.candidateCount, 0)
})

test('recovery: one unreadable session degrades to errors[] and other results survive', async (t) => {
  const home = await makeTempHome(t)
  const broken = [turnStart(0)]
  const repaired = [
    turnStart(0),
    stepStart(1),
    stepEnd(2),
    turnEnd(3, 1, 'interrupted'),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery(
      [
        { record: sessionRecord('s-broken'), events: broken },
        { record: sessionRecord('s-repaired'), events: repaired },
      ],
      { readThrows: new Set(['s-broken']) },
    ),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0].sessionId, 's-broken')
  assert.equal(result.errors[0].code, 'SESSION_QUERY_CORRUPT_SESSION')
  assert.equal(result.scanned, 1)
  assert.equal(result.candidateCount, 1)
  assert.equal(result.candidates[0].sessionId, 's-repaired')
})

test('recovery: a failing listSessions returns unavailable instead of throwing', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([], { listThrows: true }),
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.available, false)
  assert.match(result.reason, /读取会话列表失败/)
  assert.match(result.hint, /session listing exploded/)
  assert.equal(result.audit.recorded, false)
})

test('recovery: a missing sessionQuery is unavailable with an alternative, never a fake zero', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, {})
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.available, false)
  assert.match(result.reason, /sessionQuery/)
  assert.equal((await module.probe()).state, 'BLOCKED')
  const summary = await module.methods['recovery.summary']()
  assert.equal(summary.available, false)
  assert.equal(summary.candidates.available, false)
  assert.equal(summary.candidates.value, undefined)
  assert.equal(summary.resume.autoResume, false)
})

test('recovery: inspectSession is used when readSession is absent', async (t) => {
  const home = await makeTempHome(t)
  const events = [turnStart(0), userMessage(1, 'x'), stepStart(2), stepEnd(3), turnEnd(4, 1, 'interrupted')]
  const inspectOnly = {
    async listSessions() {
      return [sessionRecord('s-inspect')]
    },
    async inspectSession(sessionId, read) {
      assert.equal(sessionId, 's-inspect')
      return read({ header: header('s-inspect'), inheritedEventCount: 0, snapshotEvents: () => events })
    },
  }
  const { module } = await buildModule(home, { sessionQuery: inspectOnly })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.capabilities.scan.method, 'inspectSession')
  assert.equal(result.candidateCount, 1)
  assert.equal(result.candidates[0].sessionId, 's-inspect')
})

test('recovery: limit truncates the scan and reports totals', async (t) => {
  const home = await makeTempHome(t)
  const sessions = ['s-1', 's-2', 's-3'].map((id) => ({ record: sessionRecord(id), events: [turnStart(0), turnEnd(1)] }))
  const { module } = await buildModule(home, { sessionQuery: fakeSessionQuery(sessions) })
  const result = await module.methods['recovery.scan']({ limit: 1 })
  assert.equal(result.total, 3)
  assert.equal(result.scanned, 1)
  assert.equal(result.limit, 1)
  assert.equal(result.truncated, true)
})

test('recovery: rejects prototype-pollution parameter names', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s'), events: [] }]),
  })
  await assert.rejects(() => module.methods['recovery.scan'](JSON.parse('{"__proto__":1}')), (error) => {
    assert.equal(error.code, 'bad_request')
    return true
  })
  await assert.rejects(() => module.methods['recovery.scan']({ limit: 0 }), (error) => {
    assert.equal(error.code, 'bad_request')
    return true
  })
})

test('recovery: the last user prompt is preferred over injected context, redacted and bounded', async (t) => {
  const home = await makeTempHome(t)
  const longText = `请检查 sk-abcdefgh12345678 这个令牌 ${'很长的内容'.repeat(80)}`
  const events = [
    turnStart(0),
    userMessage(1, '旧的用户消息'),
    injectedUserMessage(2, '<system-reminder>workspace instructions</system-reminder>'),
    userMessage(3, longText),
    injectedUserMessage(4, 'later injected context'),
    stepStart(5),
    stepEnd(6),
    turnEnd(7, 1, 'interrupted'),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-redact'), events }]),
  })
  const result = await module.methods['recovery.scan']({})
  const message = result.candidates[0].lastUserMessage
  assert.equal(message.source, 'user')
  assert.ok(message.text.length <= 200)
  assert.ok(message.text.includes('[redacted]'))
  assert.equal(message.text.includes('sk-abcdefgh12345678'), false)
})

test('recovery: the latest session/title wins and evidence is capped', async (t) => {
  const home = await makeTempHome(t)
  const events = [turnStart(0), userMessage(1, 'x'), titleEvent(2, '旧标题'), titleEvent(3, '新标题'), stepStart(4)]
  for (let index = 0; index < 13; index += 1) {
    const base = 5 + index * 3
    const callId = `call_${index}`
    events.push(assistantToolCall(base, 1, 1, callId, 'bash'))
    events.push(toolCall(base + 1, 1, 1, callId, 'bash'))
    events.push(syntheticUnknownResult(base + 2, 1, 1, callId))
  }
  events.push(ev('step/end', 50, { turn: 1, step: 1 }))
  events.push(turnEnd(51, 1, 'interrupted'))
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-capped'), events }]),
  })
  const result = await module.methods['recovery.scan']({})
  const candidate = result.candidates[0]
  assert.equal(candidate.title, '新标题')
  assert.equal(candidate.unknownCallCount, 13)
  assert.deepEqual(candidate.tools, [{ name: 'bash', count: 13 }])
  assert.equal(candidate.evidence.length, 12)
  assert.ok(candidate.evidenceTruncated >= 1)
})

test('recovery: summary reports a real candidate count, resume capability and audit without session bodies', async (t) => {
  const home = await makeTempHome(t)
  const events = [turnStart(0), userMessage(1, '机密提示词不要进审计'), stepStart(2), stepEnd(3), turnEnd(4, 1, 'interrupted')]
  const { core, module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-summary'), events }]),
    agents: { get: () => undefined, resume: async () => { throw new Error('must never be called') } },
  })
  const summary = await module.methods['recovery.summary']()
  assert.equal(summary.available, true)
  assert.deepEqual(summary.candidates, { available: true, value: 1 })
  assert.equal(summary.resume.available, true)
  assert.equal(summary.resume.hostApi, 'agents.resume')
  assert.equal(summary.resume.autoResume, false)
  assert.equal(summary.lastScan.scanned, 1)
  // A second summary reuses the recent scan instead of rescanning.
  const again = await module.methods['recovery.summary']()
  assert.equal(again.lastScan.scanned, 1)
  const audit = await module.methods['recovery.audit']({ limit: 10 })
  assert.equal(audit.available, true)
  assert.equal(audit.entries.length, 1)
  assert.equal(audit.entries[0].op, 'recovery.scan')
  const auditText = await readFile(core.storage.paths.audit, 'utf8')
  assert.equal(auditText.includes('机密提示词'), false)
  assert.equal(auditText.includes('s-summary'), false)
})

test('recovery: audit returns only recovery records and tolerates a missing file', async (t) => {
  const home = await makeTempHome(t)
  const { core, module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-audit'), events: [] }]),
  })
  const empty = await module.methods['recovery.audit']({})
  assert.equal(empty.available, true)
  assert.deepEqual(empty.entries, [])
  await core.storage.audit({ op: 'startup', result: 'ok' })
  await module.methods['recovery.scan']({})
  const audit = await module.methods['recovery.audit']({})
  assert.equal(audit.entries.length, 1)
  assert.equal(audit.entries[0].op, 'recovery.scan')
})

test('recovery: every Host method is namespaced and the module policy forbids writes', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, {})
  assert.equal(module.id, 'recovery')
  assert.equal(module.title, 'nav.recovery')
  assert.deepEqual(module.requires, ['sessionQuery'])
  for (const name of Object.keys(module.methods)) assert.ok(name.startsWith('recovery.'), name)
  for (const method of ['recovery.scan', 'recovery.summary', 'recovery.audit']) assert.equal(typeof module.methods[method], 'function')
  assert.equal((await module.probe()).state, 'BLOCKED')
})

test('recovery: the module source only touches the documented continuation surfaces', async () => {
  const source = await readFile(path.resolve(import.meta.dirname, '..', 'lib', 'modules', 'i-recovery.js'), 'utf8')
  // Never a raw session-log write, a session delete, or another module's writer.
  for (const forbidden of ['.append(', '.flush(', 'sessionPersistence', 'workspaceRegistry', 'workspaceController', 'injectSession', 'sessions.get(']) {
    assert.equal(source.includes(forbidden), false, `i-recovery.js must not contain ${forbidden}`)
  }
  // Continuation goes through the two documented host surfaces only.
  for (const required of ["service('sessionQuery')", 'sessionController', "controller.prompt(", "controller.resolveAgent(", 'agent.followup(']) {
    assert.ok(source.includes(required), `i-recovery.js must use ${required}`)
  }
  // The only writes this module performs itself are audit appends to its own store.
  assert.ok(source.includes('core.storage.audit('))
})

/* -------------------------------------------------------------------------- */
/* Read surface, parallel reads and the summary seed                          */
/* -------------------------------------------------------------------------- */

test('recovery: observeSession is the preferred read surface and its lease is released', async (t) => {
  const home = await makeTempHome(t)
  const sessions = mixedSessions('s-observe', 3, [1])
  const { service, counts } = countedSessionQuery(sessions, { observe: true })
  const { module } = await buildModule(home, { sessionQuery: service })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.available, true)
  assert.equal(result.capabilities.scan.method, 'observeSession')
  assert.equal(result.capabilities.scan.detail, '')
  assert.equal(counts.observeSession, 3)
  assert.deepEqual(counts.observeOptions[0], { projectionMode: 'none' })
  assert.equal(counts.dispose, 3, 'every observation lease must be released')
  assert.equal(counts.readSession, 0, 'the cheaper read surface must win when the host offers it')
  assert.equal(result.candidateCount, 1)
  const candidate = result.candidates[0]
  assert.equal(candidate.sessionId, 's-observe-1')
  assert.equal(candidate.confidence, 'high')
  assert.equal(candidate.recommendation, 'continue-in-native-ui')
  assert.deepEqual(candidate.signals, ['turn-interrupted'])
  assert.equal(candidate.lastTurnEndReason, 'interrupted')
  assert.equal(candidate.lastUserMessage.text, '中断 1')
  assert.equal(candidate.eventCount, 5)
  assert.equal(result.eventsRead, 15)
})

test('recovery: parallel body reads preserve corpus order and match a sequential scan', async (t) => {
  const home = await makeTempHome(t)
  const sessions = mixedSessions('s-par', 12, [0, 3, 6, 9])
  const byId = new Map(sessions.map((session) => [session.record.header.id, session]))
  let inFlight = 0
  let maxInFlight = 0
  const parallel = {
    async listSessions() {
      return sessions.map((session) => session.record)
    },
    async readSession() {
      throw new Error('readSession must not be used when observeSession exists')
    },
    async observeSession(sessionId) {
      const session = byId.get(sessionId)
      const rank = sessions.indexOf(session)
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      // Later corpus positions resolve first, so completion order is reversed.
      await delay((sessions.length - rank) * 2)
      inFlight -= 1
      return { header: session.record.header, events: session.events, [Symbol.dispose]() {} }
    },
  }
  const { module } = await buildModule(home, { sessionQuery: parallel })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.capabilities.scan.method, 'observeSession')
  assert.equal(result.scanned, 12)
  assert.equal(result.eventsRead, 60)
  assert.deepEqual(
    result.candidates.map((candidate) => candidate.sessionId),
    ['s-par-0', 's-par-3', 's-par-6', 's-par-9'],
    'candidates must stay in corpus order however the reads complete',
  )
  assert.ok(maxInFlight > 1, `bodies must be read in parallel (observed ${maxInFlight})`)
  assert.ok(maxInFlight <= 6, `parallel reads must stay bounded (observed ${maxInFlight})`)

  // The same corpus read one log at a time yields the identical classification.
  const sequential = await buildModule(home, { sessionQuery: fakeSessionQuery(sessions) })
  const reference = await sequential.module.methods['recovery.scan']({})
  assert.deepEqual(result.candidates, reference.candidates)
  assert.deepEqual(result.active, reference.active)
  assert.deepEqual(result.errors, reference.errors)
  assert.equal(result.scanned, reference.scanned)
  assert.equal(result.eventsRead, reference.eventsRead)
  assert.equal(result.candidateCount, reference.candidateCount)
  assert.equal(result.truncated, reference.truncated)
})

test('recovery: a wide scan seeds the summary counts and refresh still rescans', async (t) => {
  const home = await makeTempHome(t)
  // Interrupted sessions 0, 2, 5 and 7 are inside the summary slice; 10 and 11
  // are outside it, so only the scan may count them.
  const sessions = mixedSessions('s-seed', 12, [0, 2, 5, 7, 10, 11])
  const { service, counts } = countedSessionQuery(sessions)
  const { module } = await buildModule(home, { sessionQuery: service })
  const scan = await module.methods['recovery.scan']({})
  assert.equal(scan.scanned, 12)
  assert.equal(scan.candidateCount, 6)
  assert.equal(counts.readSession, 12)

  const summary = await module.methods['recovery.summary']()
  assert.equal(counts.readSession, 12, 'the seed must answer without reading the logs again')
  assert.deepEqual(summary.candidates, { available: true, value: 4 })
  assert.equal(summary.lastScan.limit, 10)
  assert.equal(summary.lastScan.scanned, 10)
  assert.equal(summary.lastScan.candidates, 4)
  assert.equal(summary.lastScan.truncated, true)
  assert.ok(module.caches.summarySeed.stats().hits >= 1)

  await module.methods['recovery.summary']()
  assert.equal(counts.readSession, 12, 'a repeated summary stays a cache hit')

  const refreshed = await module.methods['recovery.summary']({ refresh: true })
  assert.equal(counts.readSession, 22, 'refresh must run a real ten-session scan')
  assert.deepEqual(refreshed.candidates, { available: true, value: 4 })
  assert.equal(refreshed.lastScan.limit, 10)
})

test('recovery: a narrow scan never seeds the summary and an expired seed is rescanned', async (t) => {
  const home = await makeTempHome(t)
  const sessions = mixedSessions('s-narrow', 12, [0, 2, 5, 7])
  // Fewer than ten sessions classified: the summary slice is not covered.
  const narrow = countedSessionQuery(sessions)
  const narrowModule = await buildModule(home, { sessionQuery: narrow.service })
  await narrowModule.module.methods['recovery.scan']({ limit: 5 })
  assert.equal(narrow.counts.readSession, 5)
  const narrowSummary = await narrowModule.module.methods['recovery.summary']()
  assert.equal(narrow.counts.readSession, 15, 'a narrow scan must not answer the summary')
  assert.equal(narrowSummary.lastScan.limit, 10)
  assert.deepEqual(narrowSummary.candidates, { available: true, value: 4 })

  // With a short cache lifetime the seed expires, so the summary rescans.
  const ttl = countedSessionQuery(mixedSessions('s-seed-ttl', 12, [0, 2, 5, 7]))
  const { module } = await buildModule(home, { sessionQuery: ttl.service }, { cacheTtlMs: 25 })
  await module.methods['recovery.scan']({})
  assert.equal(ttl.counts.readSession, 12)
  await delay(60)
  const summary = await module.methods['recovery.summary']()
  assert.equal(ttl.counts.readSession, 22, 'an expired seed must be replaced by a real scan')
  assert.deepEqual(summary.candidates, { available: true, value: 4 })
})

test('recovery: a refreshed wide scan replaces the summary seed', async (t) => {
  const home = await makeTempHome(t)
  const sessions = mixedSessions('s-replace', 12, [0, 2, 5, 7])
  const { service, counts } = countedSessionQuery(sessions)
  const { module } = await buildModule(home, { sessionQuery: service })
  await module.methods['recovery.scan']({})
  assert.equal(counts.readSession, 12)
  // The newest session's interrupted turn gets repaired and completed meanwhile.
  sessions[0].events = [turnStart(0), userMessage(1, '已恢复'), stepStart(2), stepEnd(3), turnEnd(4, 1, 'completed')]
  const refreshedScan = await module.methods['recovery.scan']({ refresh: true })
  assert.equal(counts.readSession, 24, 'refresh must re-read the session logs')
  assert.equal(refreshedScan.candidateCount, 3)
  const summary = await module.methods['recovery.summary']()
  assert.equal(counts.readSession, 24, 'the summary must take the refreshed counts, not re-read')
  assert.deepEqual(summary.candidates, { available: true, value: 3 })
})

// ---------------------------------------------------------------------------
// Continuation: official failed resume, copied retry, queued input, fallback
// ---------------------------------------------------------------------------

/** A session whose last turn was closed by the host's crash repair. */
function interruptedSession(id, extra = {}) {
  return {
    record: { header: header(id, extra.header ?? {}), live: extra.live === true, persisted: true },
    events: [userMessage(1, 'do the thing'), turnStart(2, 1), stepStart(3, 1, 1), assistantToolCall(4, 1, 1, 'call-1', 'read'), stepEnd(5, 1, 1), turnEnd(6, 1, 'interrupted')],
  }
}

/** A Session whose turn is still open: `turn/start` with no `turn/end`. */
function runningSession(id) {
  return {
    record: { header: header(id), live: true, persisted: true },
    events: [userMessage(1, 'do the thing'), turnStart(2, 1), stepStart(3, 1, 1)],
  }
}

/** A turn that failed with a continuable provider error. */
function failedTurnSession(id, code = 'RATE_LIMIT') {
  return {
    record: { header: header(id), live: false, persisted: true },
    events: [
      turnStart(1, 1),
      stepStart(2, 1, 1),
      userMessage(3, 'run the task'),
      ev('assistant/attempt', 4, { turn: 1, step: 1, stream: [] }),
      turnEnd(5, 1, 'error', code),
    ],
  }
}

/**
 * An interrupted turn that claimed a queued message before the crash:
 * the official restore path replays that message on the next resume.
 */
function queuedInterruptedSession(id) {
  return {
    record: { header: header(id), live: false, persisted: true },
    events: [
      userMessage(1, 'first task'),
      turnStart(2, 1),
      stepStart(3, 1, 1),
      ev('agent/inbox/spliced', 4, { target: 'next-turn', start: 0, removedCount: 0, inserted: [{ id: 'queued-1' }] }),
      ev('agent/inbox/spliced', 5, { target: 'next-turn', start: 0, removedCount: 1, inserted: [] }),
      stepEnd(6, 1, 1),
      turnEnd(7, 1, 'interrupted'),
    ],
  }
}

/** A fake agent whose followup records the copied retry message. */
function fakeAgent() {
  const messages = []
  return {
    messages,
    agent: {
      id: 'agent',
      followup(message) {
        messages.push(message)
      },
    },
  }
}

test('recovery: a failed turn is offered and continued with the official empty prompt', async (t) => {
  const home = await makeTempHome(t)
  const calls = []
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([failedTurnSession('f-1', 'RATE_LIMIT')]),
    agents: fakeAgents({}),
    sessionController: { async prompt(request) { calls.push(request); return { accepted: true } } },
  })
  const plan = await module.methods['recovery.resumePlan']({})
  assert.equal(plan.candidates.length, 1)
  const row = plan.candidates[0]
  assert.equal(row.kind, 'failed')
  assert.equal(row.eligible, true)
  assert.equal(row.strategy, 'official')
  assert.equal(row.continuation.continuingSeq, 5)
  assert.equal(row.code, 'ready')

  const answer = await module.methods['recovery.resumeOnce']({ sessionId: 'f-1', confirm: true })
  assert.equal(answer.ok, true)
  assert.equal(answer.strategy, 'official')
  assert.match(String(answer.requestId), /^acc-cont-/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].sessionId, 'f-1')
  assert.equal(calls[0].content.length, 0, 'the official resume sends no fabricated text')
  assert.equal(calls[0].mode, 'queue')
  assert.equal(answer.text, null)
})

test('recovery: a non-continuable error is not a failed candidate', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([failedTurnSession('f-2', 'CONTENT_POLICY')]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } } },
  })
  const plan = await module.methods['recovery.resumePlan']({})
  assert.equal(plan.candidates.length, 0, 'an unrecognised error code is not resumable')
})

test('recovery: an interrupted turn copies the official retry action', async (t) => {
  const home = await makeTempHome(t)
  const fake = fakeAgent()
  const resolved = []
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('c-1')]),
    agents: fakeAgents({}),
    sessionController: {
      async prompt() { throw new Error('prompt must not be used for a retry copy') },
      async resolveAgent(sessionId) { resolved.push(sessionId); return { agent: fake.agent } },
    },
  })
  const plan = await module.methods['recovery.resumePlan']({})
  const row = plan.candidates[0]
  assert.equal(row.kind, 'interrupted')
  assert.equal(row.strategy, 'retry')
  assert.equal(row.eligible, true)

  const answer = await module.methods['recovery.resumeOnce']({ sessionId: 'c-1', confirm: true })
  assert.equal(answer.strategy, 'retry')
  assert.match(String(answer.requestId), /^acc-retry-/)
  assert.deepEqual(resolved, ['c-1'])
  assert.equal(fake.messages.length, 1)
  const message = fake.messages[0]
  assert.equal(message.role, 'user')
  assert.deepEqual(message.content, [], 'the copied retry message carries no text')
  assert.equal(message.source.kind, 'retry')
  assert.equal(message.source.rpcId, answer.requestId)
  assert.equal(typeof message.id, 'string')
  assert.equal(answer.text, null)

  const audit = await readFile(path.join(home, 'acc', 'audit.jsonl'), 'utf8')
  assert.match(audit, /strategy=retry/)
})

test('recovery: without the retry surface an interrupted turn needs an explicit text fallback', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('c-2')]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } } },
  })
  const plan = await module.methods['recovery.resumePlan']({})
  assert.equal(plan.candidates[0].eligible, false)
  assert.equal(plan.candidates[0].code, 'interrupted-disabled')
  await assert.rejects(module.methods['recovery.resumeOnce']({ sessionId: 'c-2', confirm: true }), /默认不自动续跑/)

  const fallback = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('c-2')]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } } },
  }, { autoContinueTextFallback: true })
  const enabled = await fallback.module.methods['recovery.resumePlan']({})
  assert.equal(enabled.candidates[0].kind, 'interrupted')
  assert.equal(enabled.candidates[0].strategy, 'text')
  assert.equal(enabled.candidates[0].eligible, true)
})

test('recovery: queued input left by the crash is never appended to', async (t) => {
  const home = await makeTempHome(t)
  const calls = []
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([queuedInterruptedSession('q-1')]),
    agents: fakeAgents({}),
    sessionController: { async prompt(request) { calls.push(request); return { accepted: true } } },
  })
  const plan = await module.methods['recovery.resumePlan']({})
  const row = plan.candidates[0]
  assert.equal(row.kind, 'queued')
  assert.equal(row.eligible, false)
  assert.equal(row.pendingInput.claimInterrupted, 1)
  assert.match(String(row.reason), /排队输入/)
  await assert.rejects(module.methods['recovery.resumeOnce']({ sessionId: 'q-1', confirm: true }), /排队输入/)
  assert.equal(calls.length, 0, 'no message may be appended on top of restored input')
})

test('recovery: strategy selection is validated against the candidate kind', async (t) => {
  const home = await makeTempHome(t)
  const fake = fakeAgent()
  const calls = []
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('c-3'), failedTurnSession('f-3')]),
    agents: fakeAgents({}),
    sessionController: {
      async prompt(request) { calls.push(request); return { accepted: true } },
      async resolveAgent() { return { agent: fake.agent } },
    },
  })
  await assert.rejects(module.methods['recovery.resumeOnce']({ sessionId: 'c-3', confirm: true, strategy: 'official' }), /不是失败轮/)
  await assert.rejects(module.methods['recovery.resumeOnce']({ sessionId: 'f-3', confirm: true, strategy: 'retry' }), /不是崩溃中断轮/)
  await assert.rejects(module.methods['recovery.resumeOnce']({ sessionId: 'c-3', confirm: true, strategy: 'nonsense' }), /strategy/)
  const enforced = await module.methods['recovery.resumeOnce']({ sessionId: 'c-3', confirm: true, strategy: 'text', text: '  继续  ' })
  assert.equal(enforced.strategy, 'text')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].content[0].text, '继续')
})

test('recovery: a notify pass records the continuation kind of every candidate', async (t) => {
  const home = await makeTempHome(t)
  const fake = fakeAgent()
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('c-n'), failedTurnSession('f-n'), queuedInterruptedSession('q-n')]),
    agents: fakeAgents({}),
    sessionController: {
      async prompt() { return { accepted: true } },
      async resolveAgent() { return { agent: fake.agent } },
    },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'notify' })
  const pass = await module.methods['recovery.autoContinue.run']({})
  assert.equal(pass.ran, true)
  assert.equal(pass.counts.candidates, 3)
  assert.equal(pass.counts.continued, 0)
  const status = await module.methods['recovery.autoContinue.get']({})
  const bySession = Object.fromEntries(status.records.map((record) => [record.sessionId, record]))
  assert.equal(bySession['c-n'].kind, 'interrupted')
  assert.equal(bySession['f-n'].kind, 'failed')
  assert.equal(bySession['q-n'].kind, 'queued')
  assert.equal(bySession['q-n'].status, 'skipped')
})

test('recovery: auto mode continues a failed turn officially and honours the cooldown', async (t) => {
  const home = await makeTempHome(t)
  const calls = []
  const fake = fakeAgent()
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([failedTurnSession('f-a'), interruptedSession('c-a')]),
    agents: fakeAgents({}),
    sessionController: {
      async prompt(request) { calls.push({ request }); return { accepted: true } },
      async resolveAgent() { return { agent: fake.agent } },
    },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(pass.counts.continued, 2)
  assert.equal(pass.counts.official, 1)
  assert.equal(pass.counts.retry, 1)
  assert.equal(calls.length, 1, 'the failed turn used the official prompt')
  assert.equal(calls[0].request.content.length, 0)
  assert.equal(fake.messages.length, 1, 'the interrupted turn used the copied retry')

  const second = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(second.counts.continued, 0)
  const codes = second.decisions.map((decision) => decision.code)
  assert.ok(codes.includes('cooldown'), `expected cooldown in ${codes.join(',')}`)
})

test('recovery: an auto pass maps host refusals to failed and caps the pass', async (t) => {
  const home = await makeTempHome(t)
  const calls = []
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([failedTurnSession('f-1'), failedTurnSession('f-2'), failedTurnSession('f-3')]),
    agents: fakeAgents({}),
    sessionController: { async prompt(request) { calls.push(request); throw Object.assign(new Error('busy'), { code: 'session/agent-busy' }) } },
  }, { autoContinueMaxPerPass: 2 })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(calls.length, 2, 'maxPerPass caps one pass')
  assert.equal(pass.counts.continued, 0)
  assert.equal(pass.counts.skipped, 3)
})

test('recovery: subagent, live and too-fresh sessions are excluded before any strategy', async (t) => {
  const home = await makeTempHome(t)
  const fresh = {
    record: { header: header('fresh'), live: false, persisted: true },
    events: [
      userMessage(1, 'x'),
      turnStart(2, 1),
      { ...ev('turn/end', 3, { turn: 1, reason: { kind: 'interrupted' } }), time: Date.now() - 500 },
    ],
  }
  const fake = fakeAgent()
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([
      interruptedSession('child', { header: { parentSession: 'p' } }),
      // Live means "the host has this Session in memory" — which is exactly the
      // state after a restart re-seeds it. Only an open turn means busy.
      runningSession('live'),
      fresh,
    ]),
    agents: fakeAgents({ live: 'running' }),
    sessionController: {
      async prompt() { return { accepted: true } },
      async resolveAgent() { return { agent: fake.agent } },
    },
  }, { autoContinueStaleMs: 60_000 })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(fake.messages.length, 0)
  const codes = Object.fromEntries(pass.decisions.map((decision) => [decision.sessionId, decision.code]))
  assert.equal(codes.child, 'subagent')
  // A session with an open turn is reported as running work, not as a candidate.
  assert.equal(codes.live, undefined, `an open turn must not be a candidate: ${JSON.stringify(pass.decisions)}`)
  const scan = await module.methods['recovery.scan']({})
  assert.equal(scan.active.find((row) => row.sessionId === 'live')?.turn, 1)
  assert.equal(codes.fresh, 'too-fresh')
})

test('recovery: the automatic switch defaults off, persists, and exposes the strategy', async (t) => {
  const home = await makeTempHome(t)
  const { module, core } = await buildModule(home, { sessionQuery: fakeSessionQuery([]), agents: fakeAgents({}) })
  const initial = await module.methods['recovery.autoContinue.get']({})
  assert.equal(initial.enabled, false)
  assert.equal(initial.mode, 'off')
  assert.equal(initial.copyRetry, true, 'the copied retry is the default strategy')
  assert.equal(initial.textFallback, false)
  const on = await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'notify', textFallback: true })
  assert.equal(on.textFallback, true)
  const state = await core.storage.readState()
  assert.equal(state.settings.autoContinueTextFallback, true)
  await assert.rejects(module.methods['recovery.autoContinue.run']({ mode: 'auto' }), /confirm/)
  const off = await module.methods['recovery.autoContinue.set']({ enabled: false })
  assert.equal(off.enabled, false)
})

// ---------------------------------------------------------------------------
// Write visibility: dryRun previews, writes are auditable
// ---------------------------------------------------------------------------

test('recovery: dryRun previews a continuation without writing or calling the host', async (t) => {
  const home = await makeTempHome(t)
  const calls = []
  const fake = fakeAgent()
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('c-dry')]),
    agents: fakeAgents({}),
    sessionController: {
      async prompt(request) { calls.push(request); return { accepted: true } },
      async resolveAgent() { calls.push('resolve'); return { agent: fake.agent } },
    },
  })
  const answer = await module.methods['recovery.resumeOnce']({ sessionId: 'c-dry', dryRun: true })
  assert.equal(answer.ok, true)
  assert.equal(answer.dryRun, true)
  assert.equal(answer.kind, 'interrupted')
  assert.equal(answer.strategy, 'retry')
  assert.equal(answer.wouldSend, 'retry-empty')
  assert.equal(answer.text, null)
  assert.match(String(answer.requestId), /^acc-retry-/)
  assert.equal(calls.length, 0, 'dryRun never reaches the host')
  assert.equal(fake.messages.length, 0, 'dryRun never writes a message')

  const audit = await readFile(path.join(home, 'acc', 'audit.jsonl'), 'utf8')
  assert.match(audit, /recovery\.resume\.dryRun/)
  assert.equal(audit.includes('recovery.resume,'), false, 'a preview is not a write')
})

test('recovery: dryRun still refuses a session that is not a candidate', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([queuedInterruptedSession('q-dry')]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } } },
  })
  await assert.rejects(module.methods['recovery.resumeOnce']({ sessionId: 'q-dry', dryRun: true }), /排队输入/)
})

test('recovery: recovery.writes lists every continuation write and nothing else', async (t) => {
  const home = await makeTempHome(t)
  const fake = fakeAgent()
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([failedTurnSession('f-w'), interruptedSession('c-w')]),
    agents: fakeAgents({}),
    sessionController: {
      async prompt(request) { return { accepted: true } },
      async resolveAgent() { return { agent: fake.agent } },
    },
  })
  const empty = await module.methods['recovery.writes']({})
  assert.equal(empty.available, true)
  assert.deepEqual(empty.entries, [], 'no writes yet')

  await module.methods['recovery.resumeOnce']({ sessionId: 'f-w', confirm: true })
  await module.methods['recovery.resumeOnce']({ sessionId: 'c-w', confirm: true })
  const list = await module.methods['recovery.writes']({ limit: 10 })
  assert.equal(list.available, true)
  assert.equal(list.entries.length, 2)
  const bySession = Object.fromEntries(list.entries.map((entry) => [entry.sessionId, entry]))
  assert.equal(bySession['f-w'].result, 'ok')
  assert.match(bySession['f-w'].detail, /strategy=official/)
  assert.match(bySession['c-w'].detail, /strategy=retry/)
  assert.equal(typeof bySession['c-w'].ts, 'string')

  // A scan is not a session write, so it never appears here.
  await module.methods['recovery.scan']({})
  const afterScan = await module.methods['recovery.writes']({})
  assert.equal(afterScan.entries.length, 2, 'scans are excluded from the write list')
})

test('recovery: the switch round-trips between off and auto', async (t) => {
  // The page exposes exactly one control, so its mapping is the whole contract:
  // off must stop everything, and on must select the automatic strategy.
  const env = await buildModule(await makeTempHome(t), {})
  const before = await env.module.methods['recovery.autoContinue.get']({})
  assert.equal(before.available, true)
  const on = await env.module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  assert.equal(on.enabled, true)
  assert.equal(on.mode, 'auto')
  const off = await env.module.methods['recovery.autoContinue.set']({ enabled: false, mode: 'off' })
  assert.equal(off.enabled, false)
  assert.equal(off.mode, 'off')
})

test('recovery: the scan budget covers the sessions that were running, not the first N listed', async (t) => {
  // The host header carries createdAt only, so a months-old conversation ranks
  // last by the header alone even when it was the one running a second before the
  // crash. The usage cursor is the plugin's own per-session "last activity".
  const home = await makeTempHome(t)
  const interrupted = [turnStart(0), userMessage(1, '继续'), stepStart(2)]
  const finished = [turnStart(0), userMessage(1, '做完了'), turnEnd(2)]
  const sessions = []
  for (let index = 0; index < 40; index += 1) {
    const record = sessionRecord(`s-recent-${index}`)
    record.header.createdAt = T0 - index
    sessions.push({ record, events: finished })
  }
  // Created long ago, but the ledger says it wrote usage just before the crash.
  const live = sessionRecord('s-interrupted')
  live.header.createdAt = T0 - 60 * 24 * 60 * 60 * 1000
  sessions.push({ record: live, events: interrupted })

  const { module, core } = await buildModule(home, {
    sessionQuery: fakeSessionQuery(sessions),
    agents: fakeAgents({}),
  })
  await core.storage.updateLedger((doc) => {
    doc.cursor['s-interrupted'] = { seq: 12, updatedAt: new Date().toISOString() }
    return doc
  })
  const result = await module.methods['recovery.scan']({})
  assert.equal(result.available, true)
  assert.equal(result.scanned, 30, 'the budget is still 30')
  assert.ok(
    result.candidates.some((candidate) => candidate.sessionId === 's-interrupted'),
    `the recently-active session must be inside the budget: ${JSON.stringify(result.candidates.map((c) => c.sessionId))}`,
  )
})

test('recovery: a graceful restart ends the turn as aborted/disposed, which is still an interruption', async (t) => {
  // Stopping the process with SIGTERM does not leave an unbalanced turn: the host
  // writes `turn/end {kind:'aborted', reason:{kind:'disposed'}}`. That is the
  // ordinary "went away mid-turn" signature, and the only one a restart produces.
  const home = await makeTempHome(t)
  const events = [
    turnStart(0),
    userMessage(1, '继续'),
    stepStart(2),
    assistantToolCall(3, 1, 1, 'call_1', 'bash'),
    toolCall(4, 1, 1, 'call_1', 'bash'),
    toolResult(5, 1, 1, 'call_1'),
    stepEnd(6),
    turnEndDisposed(7),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-disposed'), events }]),
    agents: fakeAgents({}),
    sessionController: { async prompt() {}, async resolveAgent() { return { agent: fakeAgent().agent } } },
  })
  const scan = await module.methods['recovery.scan']({})
  assert.equal(scan.candidateCount, 1, 'a disposed abort is a candidate')
  const candidate = scan.candidates[0]
  assert.equal(candidate.lastTurnEndReason, 'aborted')
  assert.equal(candidate.lastTurnEndDetail, 'disposed')
  // The plan is the same classifier the automatic pass uses, without writing.
  const plan = await module.methods['recovery.resumePlan']({})
  const row = (plan.candidates ?? []).find((entry) => entry.sessionId === 's-disposed')
  assert.ok(row, JSON.stringify(plan.candidates?.map((entry) => entry.sessionId)))
  assert.equal(row.kind, 'interrupted')
  assert.equal(row.eligible, true, `must be continuable: ${row.reason}`)
})

test('recovery: a user stop is not continuable, even though it also aborts the turn', async (t) => {
  const home = await makeTempHome(t)
  const events = [
    turnStart(0),
    userMessage(1, '继续'),
    stepStart(2),
    ev('turn/end', 3, { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } }),
  ]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([{ record: sessionRecord('s-userstop'), events }]),
    agents: fakeAgents({}),
  })
  const scan = await module.methods['recovery.scan']({})
  const candidate = scan.candidates.find((entry) => entry.sessionId === 's-userstop')
  if (candidate !== undefined) {
    const pass = await module.methods['recovery.autoContinue.run']({ mode: 'notify' })
    const decision = (pass.decisions ?? []).find((entry) => entry.sessionId === 's-userstop')
    assert.equal(decision?.eligible, false, 'the user asked for the stop; do not undo it')
  }
})

test('recovery: an official retry the host refuses falls back to the same message', async (t) => {
  // Even a turn the host once called a continuable failure can be refused later
  // (input consumed, state moved on). The answer is not "give up": send the same
  // empty retry message through the agent, which is byte-for-byte what the
  // 「继续生成」 button sends.
  const home = await makeTempHome(t)
  const followups = []
  const agent = { followup(message) { followups.push(message) } }
  const controller = {
    async prompt() {
      const error = new Error('generation continuation is unavailable')
      error.code = 'session/agent-busy'
      error.details = { reason: 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT' }
      throw error
    },
    async resolveAgent() {
      return { agent }
    },
  }
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([failedTurnSession('f-1', 'RATE_LIMIT')]),
    agents: fakeAgents({}),
    sessionController: controller,
  })
  const answer = await module.methods['recovery.resumeOnce']({ sessionId: 'f-1', confirm: true })
  assert.equal(answer.ok, true)
  assert.equal(answer.strategy, 'retry', 'the fallback reports what it actually sent')
  assert.equal(followups.length, 1)
  assert.deepEqual(followups[0].content, [])
  assert.equal(followups[0].source.kind, 'retry')
})

test('recovery: my own retry advancing the Session does not block the next attempt', async (t) => {
  // A successful append writes inbox/spliced + user/message + turn/start, so the
  // tail seq moves. That is my own doing: the next pass must be able to retry
  // again (subject to cooldown/attempts), not call it "progressed".
  const home = await makeTempHome(t)
  const session = interruptedSession('c-own')
  // The host writes the retry into the log during `followup`, so the tail really
  // does move inside the pass. Simulating the write afterwards would leave a
  // stale recorded tail and the test would not exercise the real sequence.
  const agent = {
    followup() {
      session.events.push(
        ev('agent/inbox/spliced', 7, {}),
        ev('user/message', 8, { content: [], source: { kind: 'retry' } }),
        ev('turn/start', 9, { turn: 2 }),
      )
    },
  }
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([session]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } }, async resolveAgent() { return { agent } } },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const first = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(first.counts.continued, 1)

  const second = await module.methods['recovery.autoContinue.run']({ confirm: true })
  const codes = second.decisions.map((decision) => decision.code)
  assert.ok(!codes.includes('progressed'), `own retry must not read as progress: ${codes.join(',')}`)
  assert.ok(codes.includes('cooldown') || codes.includes('attempts'), `expected the budget to gate it: ${codes.join(',')}`)
})

test('recovery: a Session that really moved on is never continued again', async (t) => {
  // Anything the user or the model appended *after* my own retry is real progress:
  // continuing on top of it would replay work that already happened.
  const home = await makeTempHome(t)
  const session = interruptedSession('c-moved')
  const fake = fakeAgent()
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([session]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } }, async resolveAgent() { return { agent: fake.agent } } },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  await module.methods['recovery.autoContinue.run']({ confirm: true })
  session.events.push(
    ev('agent/inbox/spliced', 7, {}),
    ev('user/message', 8, { content: [], source: { kind: 'retry' } }),
    ev('turn/start', 9, { turn: 2 }),
    // The model got work done before the next interruption.
    ev('assistant/message', 10, { turn: 2, step: 1, content: [{ type: 'text', text: 'done half' }] }),
    turnEnd(11, 2, 'interrupted'),
  )
  const second = await module.methods['recovery.autoContinue.run']({ confirm: true })
  const row = second.decisions.find((decision) => decision.sessionId === 'c-moved')
  assert.equal(row.code, 'progressed', JSON.stringify(second.decisions))
})

test('recovery: the boot pass continues a session interrupted moments ago', async (t) => {
  // The whole point of the feature is to pick up a graceful restart. The 5-minute
  // "too fresh" guard exists for manual refreshes, where the user may be typing;
  // applying it to the boot tick left the feature inert after a quick restart.
  const home = await makeTempHome(t)
  const session = interruptedSession('c-boot')
  // The turn end is seconds old, not weeks.
  session.events[session.events.length - 1].time = Date.now() - 8_000
  const agent = { followup() { session.events.push(ev('user/message', 7, { content: [], source: { kind: 'retry' } })) } }
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([session]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } }, async resolveAgent() { return { agent } } },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  // The boot pass runs itself; no explicit run call. `init()` already ran with the
  // default 8 s delay, so this case drives the same path through a fresh module
  // whose delay is zero and reads the pass it recorded.
  const booted = await bootModule(home, {
    sessionQuery: fakeSessionQuery([session]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } }, async resolveAgent() { return { agent } } },
    config: { autoContinueFirstPassDelayMs: 0 },
  })
  const pass = await booted.lastPass()
  const row = pass.decisions.find((decision) => decision.sessionId === 'c-boot')
  assert.equal(row?.code, 'ready', JSON.stringify(pass.decisions))
  assert.equal(pass.counts.continued, 1)
})

test('recovery: a manual pass still refuses a session interrupted moments ago', async (t) => {
  const home = await makeTempHome(t)
  const session = interruptedSession('c-manual')
  session.events[session.events.length - 1].time = Date.now() - 8_000
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([session]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } }, async resolveAgent() { return { agent: fakeAgent().agent } } },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  const row = pass.decisions.find((decision) => decision.sessionId === 'c-manual')
  assert.equal(row?.code, 'too-fresh', JSON.stringify(pass.decisions))
  assert.equal(pass.counts.continued, 0)
})

test('recovery: queued input at refusal time is never bypassed by the fallback', async (t) => {
  // The host reports "nothing to continue" and "input already queued" with the
  // same reason string. Input queued between the scan and the write must stop the
  // fallback: appending there would run an extra turn behind the queue.
  const home = await makeTempHome(t)
  const followups = []
  let inbox = { 'next-turn': [], 'next-step': [] }
  const controller = {
    async prompt() {
      const error = new Error('generation continuation is unavailable')
      error.code = 'session/agent-busy'
      error.details = { reason: 'NO_CONTINUABLE_FAILURE_OR_PENDING_INPUT' }
      throw error
    },
    async resolveAgent() { return { agent: { followup(message) { followups.push(message) } } } },
  }
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([failedTurnSession('f-queued', 'RATE_LIMIT')]),
    agents: fakeAgents({}),
    sessionController: controller,
    sessionProjectionCache: { cachedSnapshot: () => ({ values: { inbox }, asOfSeq: 5 }) },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })

  // The scan sees an empty inbox, so the candidate is eligible.
  const plan = await module.methods['recovery.resumePlan']({})
  const row = plan.candidates.find((entry) => entry.sessionId === 'f-queued')
  assert.equal(row.code, 'ready', JSON.stringify(plan.candidates))
  assert.equal(row.strategy, 'official')

  // The user queues work before the write lands; the host then refuses.
  inbox = { 'next-turn': [{ id: 'q', role: 'user', content: [], source: { kind: 'user' } }], 'next-step': [] }
  const outcome = await module.methods['recovery.resumeOnce']({ sessionId: 'f-queued', confirm: true }).catch((error) => ({ error }))
  assert.ok(outcome.error !== undefined, 'a queued inbox must refuse the write')
  assert.equal(followups.length, 0, 'nothing may be appended behind the queue')
})

test('recovery: a record from a previous boot never counts as progress', async (t) => {
  // This is the "restart, then nothing continues" bug: the shutdown appends
  // `turn/end`, so on the next boot every Session's seq is larger than the
  // recorded one. Treating that as progress skipped every candidate on every
  // boot after the first.
  const home = await makeTempHome(t)
  const session = interruptedSession('c-reboot')
  const agent = { followup() { session.events.push(ev('user/message', 7, { content: [], source: { kind: 'retry' } })) } }
  const { module, core } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([session]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } }, async resolveAgent() { return { agent } } },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  // A record from an earlier boot, with a tail that has since moved on.
  await core.storage.updateState((state) => ({
    ...state,
    recoveryResume: {
      version: 1,
      bootId: 'previous-boot',
      lastPassAt: '2026-12-01T00:00:00.000Z',
      lastPass: null,
      sessions: {
        'c-reboot': {
          // The previous boot ended at seq 5; the shutdown appended turn/end, so
          // the Session now reports 6. That difference is expected across boots.
          sessionId: 'c-reboot', turn: 1, lastEventSeq: 5, ownSeq: 7,
          strategy: 'retry', requestId: 'earlier', status: 'continued', attempts: 1,
          bootId: 'previous-boot', lastAttemptAt: '2026-12-01T00:00:00.000Z',
          nextEligibleAt: '2026-12-01T00:02:00.000Z', reason: null,
        },
      },
    },
  }))
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  const row = pass.decisions.find((decision) => decision.sessionId === 'c-reboot')
  assert.equal(row?.code, 'ready', `a previous boot's record must not block: ${JSON.stringify(pass.decisions)}`)
  assert.equal(pass.counts.continued, 1)
})

test('recovery: a move inside the same boot is still refused', async (t) => {
  // The other half of the rule: if someone moved the Session after our attempt
  // in *this* boot, continuing on top of that would replay finished work.
  const home = await makeTempHome(t)
  const session = interruptedSession('c-moved')
  const agent = { followup() { session.events.push(ev('user/message', 7, { content: [], source: { kind: 'retry' } })) } }
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([session]),
    agents: fakeAgents({}),
    sessionController: { async prompt() { return { accepted: true } }, async resolveAgent() { return { agent } } },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const first = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(first.counts.continued, 1)
  // Someone else appends after our retry, in the same boot.
  session.events.push(ev('assistant/message', 10, { turn: 2, step: 1, content: [{ type: 'text', text: 'went on' }] }))
  const second = await module.methods['recovery.autoContinue.run']({ confirm: true })
  const row = second.decisions.find((decision) => decision.sessionId === 'c-moved')
  assert.equal(row?.code, 'progressed', JSON.stringify(second.decisions))
})

test('recovery: a host that reports the agent as running while no turn is open still resumes', async (t) => {
  // Observed live on 0.2.3-alpha.4: after a restart the agent object exists with
  // status `running` before the host knows whether a turn is open, so the pass
  // skipped a session whose log already said `turn/end {aborted, disposed}`.
  const home = await makeTempHome(t)
  const session = interruptedSession('c-booting')
  const agent = { followup() { session.events.push(ev('user/message', 7, { content: [], source: { kind: 'retry' } })) } }
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([session]),
    agents: fakeAgents({ 'c-booting': 'running' }),
    sessionController: { async prompt() { return { accepted: true } }, async resolveAgent() { return { agent } } },
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  const row = pass.decisions.find((decision) => decision.sessionId === 'c-booting')
  assert.equal(row?.code, 'ready', `a closed turn must win over a booting agent: ${JSON.stringify(pass.decisions)}`)
  assert.equal(pass.counts.continued, 1)
})
