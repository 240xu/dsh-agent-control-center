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
function turnEnd(seq, turn = 1, kind = 'completed') {
  return ev('turn/end', seq, { turn, reason: { kind } })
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
  assert.ok(module.probe().state === 'BLOCKED')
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
  assert.equal(module.probe().state, 'BLOCKED')
})

test('recovery: the module source never calls a resident write or resume surface', async () => {
  const source = await readFile(path.resolve(import.meta.dirname, '..', 'lib', 'modules', 'i-recovery.js'), 'utf8')
  for (const forbidden of ['.resume(', '.append(', '.flush(', 'sessionPersistence', 'workspaceRegistry', 'workspaceController', '.delete(', 'injectSession', 'sessions.get(']) {
    assert.equal(source.includes(forbidden), false, `i-recovery.js must not contain ${forbidden}`)
  }
  // The only host writes this module performs are audit appends to its own store.
  assert.ok(source.includes('core.storage.audit('))
  assert.ok(source.includes("service('sessionQuery')"))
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
// Manual continuation (recovery.resumePlan / recovery.resumeOnce)
// ---------------------------------------------------------------------------

/** A session whose last turn was closed by crash repair. */
function interruptedSession(id, extra = {}) {
  return {
    record: { header: header(id, extra.header ?? {}), live: extra.live === true, persisted: true },
    events: [userMessage(1, 'do the thing'), turnStart(2, 1), stepStart(3, 1, 1), assistantToolCall(4, 1, 1, 'call-1', 'read'), stepEnd(5, 1, 1), turnEnd(6, 1, 'interrupted')],
  }
}

/** A session that completed normally (never a candidate). */
function completedSession(id) {
  return {
    record: { header: header(id), live: false, persisted: true },
    events: [userMessage(1, 'hi'), turnStart(2, 1), stepStart(3, 1, 1), stepEnd(4, 1, 1), turnEnd(5, 1, 'completed')],
  }
}

/** A session the user cancelled (never auto-resumable). */
function abortedSession(id) {
  return {
    record: { header: header(id), live: false, persisted: true },
    events: [userMessage(1, 'hi'), turnStart(2, 1), stepStart(3, 1, 1), turnEnd(4, 1, 'aborted')],
  }
}

test('recovery: resumePlan marks only crash-interrupted, idle sessions as resumable', async (t) => {
  const home = await makeTempHome(t)
  const sessions = [
    interruptedSession('crash-idle'),
    interruptedSession('crash-live', { live: true }),
    interruptedSession('crash-child', { header: { parentSession: 'parent-id' } }),
    completedSession('done'),
    abortedSession('aborted'),
  ]
  const promptCalls = []
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery(sessions),
    agents: fakeAgents({}),
    sessionController: { async prompt(request) { promptCalls.push(request); return { accepted: true } } },
  })

  const plan = await module.methods['recovery.resumePlan']({ limit: 10 })
  assert.equal(plan.available, true)
  assert.equal(plan.continuation.available, true)
  assert.equal(plan.continuation.hostApi, 'sessionController.prompt')
  const byId = Object.fromEntries(plan.candidates.map((row) => [row.sessionId, row]))
  assert.equal(byId['crash-idle'].eligible, true, 'interrupted + idle is the one resumable shape')
  assert.equal(byId['crash-idle'].code, 'ready')
  assert.equal(byId['crash-idle'].lastEventSeq, 6)
  assert.equal(byId['crash-idle'].turn, 1)
  assert.equal(byId['crash-live'].eligible, false)
  assert.equal(byId['crash-live'].code, 'live')
  assert.equal(byId['crash-child'].eligible, false)
  assert.equal(byId['crash-child'].code, 'subagent')
  assert.equal(byId.done, undefined, 'a completed session is not a candidate at all')
  assert.equal(byId.aborted, undefined, 'a user-aborted session is never a candidate')
  assert.equal(plan.eligibleCount, 1)
  assert.equal(plan.ineligibleCount, 2)
  assert.equal(promptCalls.length, 0, 'the plan never calls the host')
})

test('recovery: resumePlan degrades when the host exposes no continuation API', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, { sessionQuery: fakeSessionQuery([interruptedSession('crash-idle')]), agents: fakeAgents({}) })
  const plan = await module.methods['recovery.resumePlan']({})
  assert.equal(plan.available, true)
  assert.equal(plan.continuation.available, false)
  assert.equal(plan.candidates[0].eligible, false)
  assert.equal(plan.candidates[0].code, 'no_api')
  assert.equal(plan.eligibleCount, 0)
  assert.match(plan.note, /宿主未提供续跑接口/)
})

test('recovery: resumeOnce requires confirmation and the host API, and sends the exact request', async (t) => {
  const home = await makeTempHome(t)
  const calls = []
  const { core, module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('crash-idle')]),
    agents: fakeAgents({}),
    sessionController: { async prompt(request, signal) { calls.push({ request, hasSignal: signal !== undefined }); return { accepted: true } } },
  })

  await assert.rejects(module.methods['recovery.resumeOnce']({ sessionId: 'crash-idle' }), /confirm/)
  await assert.rejects(module.methods['recovery.resumeOnce']({ sessionId: 'crash-idle', confirm: true, text: 'x'.repeat(201) }), /200/)
  await assert.rejects(module.methods['recovery.resumeOnce']({ sessionId: 'unknown-id', confirm: true }), /不在当前续跑候选/)

  const answer = await module.methods['recovery.resumeOnce']({ sessionId: 'crash-idle', confirm: true })
  assert.equal(answer.ok, true)
  assert.equal(answer.accepted, true)
  assert.equal(answer.mode, 'queue')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].request.sessionId, 'crash-idle')
  assert.equal(calls[0].request.mode, 'queue')
  assert.equal(calls[0].request.content.length, 1)
  assert.equal(calls[0].request.content[0].type, 'text')
  assert.ok(String(calls[0].request.content[0].text).length > 10, 'the default continuation text is sent')
  assert.match(String(answer.requestId), /^acc-resume-/)
  assert.equal(calls[0].request.requestId, answer.requestId)
  assert.equal(calls[0].hasSignal, true)

  // The request id is derived from the candidate, so a retry is idempotent at
  // the host (which dedupes by requestId) instead of appending a second turn.
  const retry = await module.methods['recovery.resumeOnce']({ sessionId: 'crash-idle', confirm: true })
  assert.equal(retry.requestId, answer.requestId)
  assert.equal(calls.length, 2)

  const audit = await readFile(path.join(home, 'acc', 'audit.jsonl'), 'utf8')
  assert.match(audit, /recovery\.resume/)
  assert.equal(audit.includes(String(calls[0].request.content[0].text)), false, 'the audit never stores the prompt text')
})

test('recovery: resumeOnce refuses without an API and maps host refusals to actionable errors', async (t) => {
  const home = await makeTempHome(t)
  const bare = await buildModule(home, { sessionQuery: fakeSessionQuery([interruptedSession('crash-idle')]), agents: fakeAgents({}) })
  await assert.rejects(bare.module.methods['recovery.resumeOnce']({ sessionId: 'crash-idle', confirm: true }), /宿主未提供续跑接口/)

  for (const [code, matcher] of [['session/agent-busy', /占用/], ['session/writer-held', /占用/], ['gateway/boom', /被宿主拒绝/]]) {
    const busy = await buildModule(home, {
      sessionQuery: fakeSessionQuery([interruptedSession('crash-idle')]),
      agents: fakeAgents({}),
      sessionController: { async prompt() { throw Object.assign(new Error('refused'), { code, hint: 'close the other window' }) } },
    })
    await assert.rejects(busy.module.methods['recovery.resumeOnce']({ sessionId: 'crash-idle', confirm: true }), matcher)
  }
})

test('recovery: resumeOnce takes a caller-supplied text and never exceeds its limit', async (t) => {
  const home = await makeTempHome(t)
  const calls = []
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('crash-idle')]),
    agents: fakeAgents({}),
    sessionController: { async prompt(request) { calls.push(request); return { accepted: true } } },
  })
  const answer = await module.methods['recovery.resumeOnce']({ sessionId: 'crash-idle', confirm: true, text: '  继续，但不要重复副作用调用  ' })
  assert.equal(calls[0].content[0].text, '继续，但不要重复副作用调用')
  assert.equal(answer.text, '继续，但不要重复副作用调用')
})

// ---------------------------------------------------------------------------
// Automatic continuation (P2): switch, notify pass, auto pass, guards
// ---------------------------------------------------------------------------

/** A fake sessionController that records prompts and can fail on demand. */
function fakeController(failure) {
  const calls = []
  return {
    calls,
    async prompt(request, signal) {
      calls.push({ request, hasSignal: signal !== undefined })
      if (failure !== undefined) throw failure
      return { accepted: true }
    },
  }
}

test('recovery: the automatic switch defaults off, persists, and validates its mode', async (t) => {
  const home = await makeTempHome(t)
  const { module, core } = await buildModule(home, { sessionQuery: fakeSessionQuery([]), agents: fakeAgents({}) })

  const initial = await module.methods['recovery.autoContinue.get']({})
  assert.equal(initial.available, true)
  assert.equal(initial.enabled, false, 'the user switch starts off')
  assert.equal(initial.mode, 'off')
  assert.equal(initial.configEnabled, true, 'the deployment allow is on by default')
  assert.match(String(initial.bootId), /^[0-9a-f-]{36}$/)
  assert.equal(initial.policy.maxAttempts, 2)

  await assert.rejects(module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'sometimes' }), /notify/)
  const on = await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'notify' })
  assert.equal(on.enabled, true)
  assert.equal(on.mode, 'notify')

  const state = await core.storage.readState()
  assert.equal(state.settings.autoContinue, true)
  assert.equal(state.settings.autoContinueMode, 'notify')
  const audit = await readFile(path.join(home, 'acc', 'audit.jsonl'), 'utf8')
  assert.match(audit, /recovery\.autoContinue\.set/)

  const off = await module.methods['recovery.autoContinue.set']({ enabled: false })
  assert.equal(off.enabled, false)
  assert.equal(off.mode, 'off')
})

test('recovery: notify mode records candidates and never calls the host', async (t) => {
  const home = await makeTempHome(t)
  const controller = fakeController()
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('crash-idle')]),
    agents: fakeAgents({}),
    sessionController: controller,
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'notify' })
  const pass = await module.methods['recovery.autoContinue.run']({})
  assert.equal(pass.ran, true)
  assert.equal(pass.mode, 'notify')
  assert.equal(pass.counts.candidates, 1)
  assert.equal(pass.counts.continued, 0)
  assert.equal(controller.calls.length, 0, 'notify never continues')

  const status = await module.methods['recovery.autoContinue.get']({})
  assert.equal(status.lastPass.mode, 'notify')
  const record = status.records.find((entry) => entry.sessionId === 'crash-idle')
  assert.equal(record.status, 'detected')
  assert.equal(record.attempts, 0)
})

test('recovery: auto mode continues an eligible session once, with a stable request id', async (t) => {
  const home = await makeTempHome(t)
  const controller = fakeController()
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('crash-idle')]),
    agents: fakeAgents({}),
    sessionController: controller,
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })

  await assert.rejects(module.methods['recovery.autoContinue.run']({}), /confirm/)
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(pass.ran, true)
  assert.equal(pass.counts.continued, 1)
  assert.equal(controller.calls.length, 1)
  assert.equal(controller.calls[0].request.sessionId, 'crash-idle')
  assert.equal(controller.calls[0].request.mode, 'queue')
  assert.match(String(controller.calls[0].request.requestId), /^acc-auto-/)

  const record = (await module.methods['recovery.autoContinue.get']({})).records.find((entry) => entry.sessionId === 'crash-idle')
  assert.equal(record.status, 'continued')
  assert.equal(record.attempts, 1)
  assert.ok(record.nextEligibleAt !== null, 'a cooldown is set after an attempt')

  // The same session in the same boot is no longer eligible: cooldown.
  const second = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(second.counts.continued, 0)
  assert.equal(second.counts.skipped, 1)
  assert.equal(controller.calls.length, 1, 'no second prompt')
  const decision = second.decisions.find((entry) => entry.sessionId === 'crash-idle')
  assert.equal(decision.code, 'cooldown')
})

test('recovery: auto mode caps a pass, honours max attempts, and maps failures', async (t) => {
  const home = await makeTempHome(t)
  const controller = fakeController(Object.assign(new Error('busy'), { code: 'session/agent-busy' }))
  const sessions = [interruptedSession('a'), interruptedSession('b'), interruptedSession('c')]
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery(sessions),
    agents: fakeAgents({}),
    sessionController: controller,
  }, { autoContinueMaxPerPass: 2, autoContinueCooldownMs: 60_000 })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(controller.calls.length, 2, 'maxPerPass caps one pass')
  assert.equal(pass.counts.continued, 0)
  assert.equal(pass.counts.skipped, 3, 'busy sessions are skipped, not failed, and the third waits')
  const records = (await module.methods['recovery.autoContinue.get']({})).records
  const busy = records.filter((entry) => entry.status === 'skipped')
  assert.equal(busy.length, 2)
  assert.match(String(busy[0].reason), /agent-busy/)
})

test('recovery: a real failure is reported as failed and never retried within the cooldown', async (t) => {
  const home = await makeTempHome(t)
  const controller = fakeController(Object.assign(new Error('boom'), { code: 'internal' }))
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('a')]),
    agents: fakeAgents({}),
    sessionController: controller,
  })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(pass.counts.failed, 1)
  const record = (await module.methods['recovery.autoContinue.get']({})).records.find((entry) => entry.sessionId === 'a')
  assert.equal(record.status, 'failed')
  assert.equal(record.attempts, 1)
})

test('recovery: guards skip subagent, live and too-fresh sessions in a pass', async (t) => {
  const home = await makeTempHome(t)
  const fresh = {
    record: { header: header('fresh'), live: false, persisted: true },
    events: [
      ev('user/message', 1, { id: 'u1', role: 'user', content: [{ type: 'text', text: 'x' }], source: { kind: 'user' } }, { surfaceOp: 'append' }),
      ev('turn/start', 2, { turn: 1 }),
      { ...ev('turn/end', 3, { turn: 1, reason: { kind: 'interrupted' } }), time: Date.now() - 500 },
    ],
  }
  const controller = fakeController()
  const { module } = await buildModule(home, {
    sessionQuery: fakeSessionQuery([interruptedSession('child', { header: { parentSession: 'p' } }), interruptedSession('live', { live: true }), fresh]),
    agents: fakeAgents({}),
    sessionController: controller,
  }, { autoContinueStaleMs: 60_000 })
  await module.methods['recovery.autoContinue.set']({ enabled: true, mode: 'auto' })
  const pass = await module.methods['recovery.autoContinue.run']({ confirm: true })
  assert.equal(controller.calls.length, 0)
  const codes = Object.fromEntries(pass.decisions.map((entry) => [entry.sessionId, entry.code]))
  assert.equal(codes.child, 'subagent')
  assert.equal(codes.live, 'live')
  assert.equal(codes.fresh, 'too-fresh')
})

test('recovery: an off switch refuses a manual pass and records nothing', async (t) => {
  const home = await makeTempHome(t)
  const { module } = await buildModule(home, { sessionQuery: fakeSessionQuery([interruptedSession('a')]), agents: fakeAgents({}) })
  await assert.rejects(module.methods['recovery.autoContinue.run']({}), /未开启/)
  const status = await module.methods['recovery.autoContinue.get']({})
  assert.equal(status.lastPass, null)
  assert.equal(status.records.length, 0)
})
