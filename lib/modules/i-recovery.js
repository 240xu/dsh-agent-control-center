/**
 * I · Recovery detection — a read-only scan for sessions whose final turn was
 * interrupted. The host already repairs such a log: agent-loop resume appends
 * synthetic tool results (`TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`) plus the
 * closing `step/end` and `turn/end { reason: { kind: 'interrupted' } }`, while
 * session-query balances the same tail in memory on a cold read. This module
 * never repairs, resumes, injects, or writes a session log; it reports what the
 * host's own event semantics already recorded so the user can continue in the
 * native session UI.
 * @module dsh-agent-control-center/modules/recovery
 */
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createCache, resolveCacheTtlMs, scheduleWarmup, withCacheMeta } from '../core/cache.js'

/** Synthetic result codes produced only by `@deepseek-ai/dsh-session/repair`. */
const RECOVERY_CODES = new Set(['TOOL_OUTCOME_UNKNOWN', 'TOOL_NOT_STARTED'])
/** `message.id` prefixes the repair uses for its synthetic tool results. */
const SYNTHETIC_RESULT_PREFIXES = ['interrupted-tool-result-', 'forked-tool-result-']
const DEFAULT_LIMIT = 30
const MAX_LIMIT = 100
const SUMMARY_SCAN_LIMIT = 10
const SUMMARY_CACHE_MS = 60_000
/** Default lifetime of one scan; `config.cacheTtlMs` overrides it. */
const SCAN_TTL_MS = 30_000
/** One entry per scan limit; the page and the summary use two of them. */
const CACHE_MAX_ENTRIES = 8
const MAX_EVIDENCE = 12
const MAX_TOTAL_EVENTS = 200_000
const SUMMARY_TEXT_MAX = 200
const AUDIT_SCAN_LIMIT = 50
/** Records kept in the resume document; older sessions fall off the list. */
const MAX_RESUME_RECORDS = 200
/** The resume document lives inside the plugin's own state file. */
const RESUME_STATE_KEY = 'recoveryResume'
const RESUME_VERSION = 1
/** First automatic pass runs after the host has settled, not during boot. */
const AUTO_FIRST_PASS_DELAY_MS = 8_000
/**
 * Bounded parallel body reads. Each read is one host call that opens a log,
 * zstd-decodes it and parses its JSONL, so overlapping a few sessions hides
 * decode and disk latency while keeping the number of logs held in memory
 * fixed rather than proportional to the scan limit.
 */
const READ_CONCURRENCY = 6
/** Cache key of the ten-session counts derived by the last completed wide scan. */
const SUMMARY_SEED_KEY = 'recovery.summarySeed'

/**
 * What this module does and does not do. Exposed so the page and diagnostics can
 * state the guarantee without duplicating it.
 */
const POLICY = Object.freeze({
  readOnly: true,
  autoResume: false,
  injectsMessages: false,
  writesSessionLog: false,
  callsResumeApi: false,
  subscribesHostEvents: false,
  deletesSessions: false,
  note: '只读检测：不自动续跑、不注入消息、不往会话日志追加事件、不绕过写占用、不无差别唤醒会话。',
})

/** @param {number} value @returns {string | null} */
function isoTime(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  try {
    return new Date(value).toISOString()
  } catch {
    return null
  }
}

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
  if (error !== null && typeof error === 'object' && typeof (/** @type {Record<string, unknown>} */ (error).message) === 'string') {
    return /** @type {string} */ (/** @type {Record<string, unknown>} */ (error).message)
  }
  return String(error)
}

/** @param {unknown} error @returns {string} */
function errorCode(error) {
  if (error !== null && typeof error === 'object') {
    const code = /** @type {Record<string, unknown>} */ (error).code
    if (typeof code === 'string' && code.length > 0) return code
    const name = /** @type {Record<string, unknown>} */ (error).name
    if (typeof name === 'string' && name.length > 0) return name
  }
  return 'error'
}

/**
 * Redact a session-body excerpt before it leaves the module. On top of the
 * shared util mask (which covers `sk_`-style keys, bearer tokens and long hex),
 * dash-style provider keys such as `sk-…` are masked here.
 * @param {string} text
 * @param {(text: string, max?: number) => string} redact
 * @param {number} [max]
 * @returns {string}
 */
function redactExcerpt(text, redact, max = SUMMARY_TEXT_MAX) {
  const masked = String(text ?? '').replace(/\bsk-[A-Za-z0-9._-]{8,}/g, '[redacted]')
  return redact(masked, max)
}

/**
 * Concatenated text blocks of one message, redacted and bounded. Session bodies
 * never leave this module unredacted.
 * @param {unknown} message
 * @param {(text: string, max?: number) => string} redact
 * @returns {string}
 */
function messageText(message, redact) {
  if (message === null || typeof message !== 'object') return ''
  const content = /** @type {Record<string, unknown>} */ (message).content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    const record = /** @type {Record<string, unknown>} */ (block)
    if (record.type !== 'text' || typeof record.text !== 'string') continue
    if (record.text.length > 0) parts.push(record.text)
  }
  return redactExcerpt(parts.join('\n').trim(), redact, SUMMARY_TEXT_MAX)
}

/**
 * Latest log-backed session title (`session/title` is latest-wins, log-only).
 * @param {readonly any[]} events
 * @returns {string | null}
 */
function titleOf(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'session/title') continue
    const title = event.data?.title
    if (typeof title === 'string' && title.length > 0) return title
  }
  return null
}

/**
 * Most recent human prompt. Injected context (`source.kind !== 'user'`, e.g.
 * `agent-instructions`) is skipped when a direct user message exists.
 * @param {readonly any[]} events
 * @param {(text: string, max?: number) => string} redact
 * @returns {{ seq: number, time: string | null, source: string, text: string } | null}
 */
function lastUserMessage(events, redact) {
  /** @type {{ seq: number, time: string | null, source: string, text: string } | null} */
  let fallback = null
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const message = event.data
    const source = message?.source
    const sourceKind = source !== null && typeof source === 'object' && typeof source.kind === 'string' ? source.kind : 'unknown'
    const text = messageText(message, redact)
    const entry = { seq: typeof event.seq === 'number' ? event.seq : -1, time: isoTime(event.time), source: sourceKind, text }
    if (sourceKind === 'user') return entry
    if (fallback === null) fallback = entry
  }
  return fallback
}

/**
 * A synthetic unknown-outcome tool result, recognized by the recovery code the
 * repair library alone produces. `verifiedId` records the deterministic
 * `interrupted-tool-result-<callId>-<seq>` id as extra evidence.
 * @param {any} event
 * @returns {{ code: string, callId: string | null, verifiedId: boolean } | null}
 */
function unknownOutcomeOf(event) {
  if (event?.type !== 'tool/result') return null
  const code = event.data?.error?.code
  if (typeof code !== 'string' || !RECOVERY_CODES.has(code)) return null
  const message = event.data?.message
  const callId = typeof message?.toolCallId === 'string' ? message.toolCallId : null
  const id = typeof message?.id === 'string' ? message.id : ''
  return {
    code,
    callId,
    verifiedId: SYNTHETIC_RESULT_PREFIXES.some((prefix) => id.startsWith(prefix)),
  }
}

/**
 * Fold one session's raw event log into the facts this module reports. Every
 * rule is event-semantic; nothing is inferred from file times or names.
 *
 * Lifecycle rules:
 * - the last `turn/end` carries `reason.kind === 'interrupted'` and no later
 *   `turn/start` exists → the host crash-repaired the final turn;
 * - an open `turn/start` at the end is a raw live snapshot (cold reads are
 *   balanced in memory), so it is a candidate only when its Agent is not
 *   running;
 * - an open `step/start` with no open turn is an inconsistent log;
 * - synthetic unknown-outcome results count only inside the final turn;
 *   `forked` closers (fork seeds) are inherited history, never an interruption.
 *
 * @param {readonly any[]} events
 * @param {(text: string, max?: number) => string} redact
 */
function analyse(events, redact) {
  /** @type {Map<string, string>} */
  const callNames = new Map()
  /** @type {Set<string>} */
  const resultedCalls = new Set()
  /** @type {Map<number, any>} */
  const turnStarts = new Map()
  let openTurn = null
  let openStep = null
  let openTurnStart = null
  let openStepStart = null
  let lastTurnEnd = null
  let interruptedEnd = null

  for (const event of events) {
    switch (event?.type) {
      case 'turn/start':
        openTurn = typeof event.data?.turn === 'number' ? event.data.turn : null
        openStep = null
        openStepStart = null
        openTurnStart = event
        interruptedEnd = null
        if (typeof openTurn === 'number') turnStarts.set(openTurn, event)
        break
      case 'turn/end':
        if (event.data?.reason?.kind === 'interrupted') interruptedEnd = event
        openTurn = null
        openStep = null
        openStepStart = null
        lastTurnEnd = event
        break
      case 'step/start':
        openStep = typeof event.data?.step === 'number' ? event.data.step : null
        openStepStart = event
        break
      case 'step/end':
        openStep = null
        openStepStart = null
        break
      case 'assistant/message': {
        const blocks = event.data?.message?.content
        if (!Array.isArray(blocks)) break
        for (const block of blocks) {
          if (block === null || typeof block !== 'object') continue
          if (block.type !== 'tool-call' || typeof block.id !== 'string' || typeof block.name !== 'string') continue
          if (!callNames.has(block.id)) callNames.set(block.id, block.name)
        }
        break
      }
      case 'tool/call': {
        const callId = event.data?.callId
        if (typeof callId === 'string' && typeof event.data?.name === 'string') callNames.set(callId, event.data.name)
        break
      }
      case 'tool/result': {
        const callId = event.data?.message?.toolCallId
        if (typeof callId === 'string') resultedCalls.add(callId)
        break
      }
      default:
        break
    }
  }

  const lastEvent = events.length > 0 ? events[events.length - 1] : null
  const lastTurnEndKind = typeof lastTurnEnd?.data?.reason?.kind === 'string' ? lastTurnEnd.data.reason.kind : null
  const finalTurn = openTurn !== null ? openTurn : lastTurnEnd !== null ? lastTurnEnd.data?.turn ?? null : null
  const finalStart = finalTurn !== null ? turnStarts.get(finalTurn) ?? null : null
  const regionStart = typeof finalStart?.seq === 'number' ? finalStart.seq : Number.NEGATIVE_INFINITY

  /** @type {Array<{ seq: number, callId: string | null, code: string, name: string | null, verifiedId: boolean }>} */
  const unknownCalls = []
  /** @type {Array<{ seq: number, name: string | null }>} */
  const pendingCalls = []
  /** @type {Map<string, any>} */
  const regionCalls = new Map()
  for (const event of events) {
    if (typeof event?.seq !== 'number' || event.seq < regionStart) continue
    if (event.type === 'tool/call') {
      const callId = event.data?.callId
      if (typeof callId === 'string') {
        regionCalls.set(callId, {
          seq: event.seq,
          name: typeof event.data?.name === 'string' ? event.data.name : callNames.get(callId) ?? null,
        })
      }
      continue
    }
    const unknown = unknownOutcomeOf(event)
    if (unknown !== null) {
      unknownCalls.push({
        seq: event.seq,
        callId: unknown.callId,
        code: unknown.code,
        name: unknown.callId === null ? null : callNames.get(unknown.callId) ?? null,
        verifiedId: unknown.verifiedId,
      })
    }
  }
  for (const [callId, call] of regionCalls) {
    if (resultedCalls.has(callId)) continue
    pendingCalls.push({ seq: call.seq, name: call.name })
  }

  /** @type {string[]} */
  const signals = []
  if (interruptedEnd !== null) signals.push('turn-interrupted')
  if (openTurn !== null) signals.push('turn-open')
  if (openStep !== null) signals.push('step-open')
  for (const call of unknownCalls) {
    const signal = call.code === 'TOOL_NOT_STARTED' ? 'tool-not-started' : 'tool-outcome-unknown'
    if (!signals.includes(signal)) signals.push(signal)
  }

  const forked = lastTurnEndKind === 'forked'
  /** @type {string | null} */
  let recommendation = null
  /** @type {'high' | 'medium' | 'low' | null} */
  let confidence = null
  let candidate = false
  if (interruptedEnd !== null) {
    candidate = true
    recommendation = 'continue-in-native-ui'
    confidence = 'high'
  } else if (openTurn !== null) {
    candidate = true
    recommendation = 'check-stalled-turn'
    confidence = 'medium'
  } else if (openStep !== null) {
    candidate = true
    recommendation = 'inspect-incomplete-log'
    confidence = 'low'
  } else if (unknownCalls.length > 0 && !forked) {
    candidate = true
    recommendation = 'verify-tool-outcome'
    confidence = 'medium'
  }

  /** @type {Array<Record<string, unknown>>} */
  const evidence = []
  if (interruptedEnd !== null) {
    evidence.push({
      kind: 'turn-interrupted',
      type: 'turn/end',
      seq: interruptedEnd.seq,
      turn: interruptedEnd.data?.turn ?? null,
      detail: `turn ${String(interruptedEnd.data?.turn ?? '?')} 由宿主的崩溃修复合成为 interrupted`,
    })
  }
  if (openTurn !== null && openTurnStart !== null) {
    evidence.push({
      kind: 'turn-open',
      type: 'turn/start',
      seq: openTurnStart.seq,
      turn: openTurn,
      detail: `turn ${openTurn} 有 turn/start 但日志结尾没有 turn/end`,
    })
  }
  if (openStep !== null && openStepStart !== null) {
    evidence.push({
      kind: 'step-open',
      type: 'step/start',
      seq: openStepStart.seq,
      step: openStep,
      detail: `step ${openStep} 有 step/start 但日志结尾没有 step/end`,
    })
  }
  for (const call of unknownCalls) {
    evidence.push({
      kind: call.code === 'TOOL_NOT_STARTED' ? 'tool-not-started' : 'tool-outcome-unknown',
      type: 'tool/result',
      seq: call.seq,
      callId: call.callId,
      tool: call.name,
      code: call.code,
      detail: `${call.name ?? '未知工具'} 的调用结果未持久化（${call.code}${call.verifiedId ? '，合成 id 已确认' : ''}）`,
    })
  }
  for (const call of pendingCalls) {
    evidence.push({
      kind: 'tool-pending',
      type: 'tool/call',
      seq: call.seq,
      tool: call.name,
      detail: `${call.name ?? '未知工具'} 有 tool/call 但没有对应的 tool/result`,
    })
  }
  const evidenceTruncated = Math.max(0, evidence.length - MAX_EVIDENCE)
  const shownEvidence = evidence.slice(0, MAX_EVIDENCE)

  /** @type {Map<string, { name: string | null, count: number }>} */
  const toolCounts = new Map()
  /** @type {'unknown-outcome' | 'pending' | 'none'} */
  const toolsSource = unknownCalls.length > 0 ? 'unknown-outcome' : pendingCalls.length > 0 ? 'pending' : 'none'
  const countedCalls = unknownCalls.length > 0 ? unknownCalls : pendingCalls
  for (const call of countedCalls) {
    const key = call.name ?? ''
    const existing = toolCounts.get(key)
    if (existing === undefined) toolCounts.set(key, { name: call.name ?? null, count: 1 })
    else existing.count += 1
  }
  const tools = [...toolCounts.values()].sort((left, right) => right.count - left.count)

  return {
    candidate,
    recommendation,
    confidence,
    eventCount: events.length,
    signals,
    evidence: shownEvidence,
    evidenceTruncated,
    tools,
    toolsSource,
    unknownCallCount: unknownCalls.length,
    pendingCallCount: pendingCalls.length,
    openTurn,
    openStep,
    finalTurn,
    lastTurnEndKind,
    lastEvent,
    title: titleOf(events),
    lastUserMessage: lastUserMessage(events, redact),
  }
}

/**
 * User-facing text suggestion. Text only — this module never acts on it.
 * @param {string | null} recommendation
 * @param {Array<{ name: string | null, count: number }>} tools
 * @returns {string}
 */
function suggestionFor(recommendation, tools) {
  const names = tools.map((tool) => tool.name ?? '未知工具').slice(0, 3).join('、')
  switch (recommendation) {
    case 'continue-in-native-ui':
      return tools.length > 0
        ? `在原生会话界面打开该会话继续。宿主恢复时会补齐未知结果并闭合 turn，但不会自动重试有副作用的工具（涉及：${names}）；请先确认这些调用是否已产生外部影响。`
        : '在原生会话界面打开该会话继续。宿主恢复时会补齐中断 turn 的合成结果并闭合日志，不会自动重试任何工具。'
    case 'check-stalled-turn':
      return '该会话的 turn 未闭合且当前没有运行中的 Agent（可能是已停滞的 turn）。请在原生会话界面打开并继续该会话，由宿主完成日志修复；本插件不会自动继续。'
    case 'inspect-incomplete-log':
      return '日志以未闭合的 step 结束而 turn 已闭合，可能是不完整的日志。请只读检查该会话，必要时在原生会话界面重新打开以触发宿主恢复。'
    case 'verify-tool-outcome':
      return `最后的 turn 中存在结果未知的工具调用（${names || '未知工具'}）。请先确认外部状态，再决定是否在原生界面重试；本插件不会自动重试。`
    default:
      return '请在原生会话界面打开该会话继续；本插件只做检测。'
  }
}

/**
 * @param {Record<string, any>} core
 */
export default function createModule(core) {
  const { util, errors } = core
  /** Identifies this plugin load; a boot pass may only act once per boot. */
  const BOOT_ID = randomUUID()
  /** @param {string} name */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /**
   * @param {string} reason
   * @param {string} [hint]
   */
  function unavailable(reason, hint) {
    return { available: false, reason: String(reason), ...(hint === undefined ? {} : { hint: String(hint) }) }
  }

  /** Read-only capability: can this deployment enumerate and load session events? */
  function scanCapability() {
    const sessionQuery = service('sessionQuery')
    if (sessionQuery === undefined || sessionQuery === null) {
      return unavailable('宿主未提供 sessionQuery 服务', '请在宿主原生会话列表中查看并继续历史会话')
    }
    if (typeof sessionQuery.listSessions !== 'function') {
      return unavailable('sessionQuery 缺少 listSessions 方法', '请在宿主原生会话列表中查看历史会话')
    }
    const hasObserve = typeof sessionQuery.observeSession === 'function'
    const hasRead = typeof sessionQuery.readSession === 'function'
    const hasInspect = typeof sessionQuery.inspectSession === 'function'
    if (!hasObserve && !hasRead && !hasInspect) {
      return unavailable('sessionQuery 缺少读取事件本体的方法（readSession / inspectSession）', 'listEvents 只返回事件摘要、没有 data，无法判定中断语义')
    }
    return {
      available: true,
      method: hasObserve ? 'observeSession' : hasRead ? 'readSession' : 'inspectSession',
      detail: hasObserve || hasRead ? '' : '降级读取：readSession 缺失，改用 inspectSession + snapshotEvents',
    }
  }

  /** Continuation text used by a manual resume; P2 makes it configurable instead. */
  const CONTINUE_TEXT = '继续未完成的任务；不要重复已经产生外部影响的工具调用。'

  /**
   * The one host path that can actually continue a session from inside the
   * plugin: `sessionController.prompt`. It resolves the agent (from persistence,
   * with the session's preset composed), repairs the interrupted tail, and appends
   * a new user turn; the request id makes a retry idempotent.
   */
  function continuationCapability() {
    const controller = service('sessionController')
    const available = typeof controller?.prompt === 'function'
    return {
      available,
      hostApi: available ? 'sessionController.prompt' : null,
      mode: 'new-turn',
      note: available
        ? '手动续跑会追加一条新的用户消息（不是复活旧轮）：模型可见、可审计、幂等 requestId；不做任何自动批准。'
        : '宿主未提供 sessionController.prompt：插件内无法续跑，仍需在原生会话界面继续。',
    }
  }

  /**
   * One candidate's manual-resume decision. Conservative by construction: only
   * a crash-closed `interrupted` turn qualifies, and a session that may still be
   * running is never touched.
   * @param {Record<string, any>} candidate
   * @param {{ available: boolean }} continuation
   * @returns {{ eligible: boolean, code: string, reason: string }}
   */
  function resumeDecision(candidate, continuation) {
    const signals = Array.isArray(candidate.signals) ? candidate.signals : []
    if (!continuation.available) return { eligible: false, code: 'no_api', reason: '宿主未提供续跑接口' }
    if (candidate.live === true || candidate.liveness === 'running') return { eligible: false, code: 'live', reason: '会话仍在运行' }
    if (candidate.liveness === 'unknown') return { eligible: false, code: 'liveness-unknown', reason: '无法确认会话是否仍在运行' }
    if (candidate.parentSession !== null && candidate.parentSession !== undefined) return { eligible: false, code: 'subagent', reason: '子代理会话由父级负责，插件不续跑' }
    if (candidate.lastTurnEndReason !== 'interrupted' || !signals.includes('turn-interrupted')) {
      return { eligible: false, code: 'not-interrupted', reason: '中断信号不是崩溃造成的 interrupted 轮' }
    }
    return { eligible: true, code: 'ready', reason: '' }
  }

  /** Resume capability: the host API exists, this module never calls it. */
  function resumeCapability() {
    const agents = service('agents')
    const agentResume = typeof agents?.resume === 'function'
    const loopResume = typeof service('agentLoop')?.resume === 'function'
    const available = agentResume || loopResume
    return {
      available,
      hostApi: agentResume ? 'agents.resume' : loopResume ? 'agentLoop.resume' : null,
      mode: 'native-ui',
      autoResume: false,
      note: available
        ? '宿主提供公开 resume 接口，但它会取得会话写占用、追加合成修复事件并启动 Agent；本插件不调用，需用户在原生会话界面继续。'
        : '未发现公开 resume 接口；请在原生会话界面继续对话，由宿主自身完成恢复。',
    }
  }

  /** @param {string} sessionId @returns {'running' | 'idle' | 'not-live' | 'unknown'} */
  function agentStatus(sessionId) {
    const agents = service('agents')
    if (typeof agents?.get !== 'function') return 'unknown'
    try {
      const agent = agents.get(sessionId)
      if (agent === undefined || agent === null) return 'not-live'
      return agent.status === 'running' ? 'running' : 'idle'
    } catch {
      // A liveness probe failure must not fail the whole read-only scan.
      return 'unknown'
    }
  }

  /**
   * Analyse one session's event bodies through the cheapest read surface the
   * host offers. `observeSession` is a read-only observation of the same
   * balanced log `readSession` returns, without the per-call corpus listing,
   * replay validation and event copies; its lease is released as soon as the
   * fold has read the events, so the host can drop the parsed log. `readSession`
   * and `inspectSession` stay as fallbacks for hosts that lack it.
   * @param {Record<string, any>} sessionQuery
   * @param {string} sessionId
   * @param {string} method
   */
  async function analyseSession(sessionQuery, sessionId, method) {
    if (method === 'observeSession') {
      const observation = await sessionQuery.observeSession(sessionId, { projectionMode: 'none' })
      try {
        const events = Array.isArray(observation?.events) ? observation.events : []
        return analyse(events, util.redact)
      } finally {
        try {
          observation?.[Symbol.dispose]?.()
        } catch {
          // A lease-release failure must not turn a finished read into a scan error.
        }
      }
    }
    if (method === 'readSession') {
      const snapshot = await sessionQuery.readSession(sessionId)
      return analyse(Array.isArray(snapshot?.events) ? snapshot.events : [], util.redact)
    }
    const inspected = await sessionQuery.inspectSession(sessionId, (session) => ({
      session: session.header,
      events: session.snapshotEvents(),
    }))
    return analyse(Array.isArray(inspected?.events) ? inspected.events : [], util.redact)
  }

  /**
   * Read and analyse one queued session. A read failure stays per-session: the
   * scan reports it in `errors[]` and keeps every other result.
   * @param {Record<string, any>} sessionQuery
   * @param {any} record
   * @param {string} method
   */
  async function readOne(sessionQuery, record, method) {
    const header = record?.header
    const sessionId = typeof header?.id === 'string' ? header.id : ''
    if (sessionId.length === 0) return { skipped: true }
    const status = agentStatus(sessionId)
    try {
      const analysis = await analyseSession(sessionQuery, sessionId, method)
      return { sessionId, status, record, analysis }
    } catch (error) {
      return {
        sessionId,
        status,
        record,
        error: { sessionId, code: errorCode(error), message: util.redact(errorMessage(error), 160) },
      }
    }
  }

  /**
   * Read and analyse one batch of queued sessions concurrently. Results are
   * returned by position, so the caller folds a batch in corpus order; a batch
   * is small enough that one slow log only delays its own batch.
   * @param {Record<string, any>} sessionQuery
   * @param {readonly any[]} batch
   * @param {string} method
   * @returns {Promise<Array<Record<string, any>>>}
   */
  async function readBatch(sessionQuery, batch, method) {
    return Promise.all(batch.map((record) => readOne(sessionQuery, record, method)))
  }

  const scanTtlMs = resolveCacheTtlMs(core.config, 'recovery', SCAN_TTL_MS)
  // The summary is derived from a scan of its own limit, so it keeps its own
  // (longer) lifetime; a configured `recovery` value tunes both.
  const summaryTtlMs = resolveCacheTtlMs(core.config, 'recovery', SUMMARY_CACHE_MS)
  const scanCache = createCache({ ttlMs: scanTtlMs, maxEntries: CACHE_MAX_ENTRIES, label: 'recovery:scan' })
  const summaryCache = createCache({ ttlMs: summaryTtlMs, maxEntries: 4, label: 'recovery:summary' })
  // Ten-session counts recorded by the last completed wide scan. It lives no
  // longer than a summary result and `refresh` never reads it, so a summary can
  // only ever be as stale as a cached scan of the very same sessions.
  const summarySeedCache = createCache({ ttlMs: summaryTtlMs, maxEntries: 1, label: 'recovery:summarySeed' })

  /**
   * A scan that hit a transient failure (`available:false`) is not stored, so
   * recovering host services are retried instead of pinned for the whole TTL.
   * @param {any} value
   * @returns {boolean}
   */
  function scanCacheable(value) {
    return value !== null && typeof value === 'object' && value.available === true
  }

  /**
   * @param {number} limit
   * @returns {string}
   */
  function scanKey(limit) {
    return JSON.stringify(['recovery.scan', limit])
  }

  /**
   * One bounded, read-only scan. Bodies are read by a small parallel pool (see
   * {@link readAll}), but classification, candidate ordering and the total-event
   * budget are folded in corpus order, so the reported result matches a strictly
   * sequential scan of the same queue.
   * @param {Record<string, unknown>} params
   */
  async function scanSessions(params) {
    const p = util.paramsObject(params)
    const limit = Math.trunc(util.numParam(p, 'limit', { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT }))
    const scan = scanCapability()
    const resume = resumeCapability()
    if (!scan.available) {
      return {
        ...unavailable(scan.reason, scan.hint),
        generatedAt: new Date().toISOString(),
        capabilities: { scan, resume },
        policy: POLICY,
        audit: { recorded: false, reason: '未执行扫描：能力缺失' },
      }
    }
    const sessionQuery = service('sessionQuery')
    let records
    try {
      records = await sessionQuery.listSessions()
    } catch (error) {
      return {
        ...unavailable('读取会话列表失败', util.redact(errorMessage(error), 160)),
        generatedAt: new Date().toISOString(),
        capabilities: { scan, resume },
        policy: POLICY,
        audit: { recorded: false, reason: '未执行扫描：会话列表不可读' },
      }
    }
    const all = Array.isArray(records) ? records : []
    const queue = all.slice(0, limit)
    /** @type {Array<Record<string, unknown>>} */
    const candidates = []
    /** @type {Array<Record<string, unknown>>} */
    const active = []
    /** @type {Array<Record<string, unknown>>} */
    const errors = []
    // Counts over the first SUMMARY_SCAN_LIMIT records, which are exactly the
    // slice `recovery.summary` scans on its own. Recording them here lets a
    // later summary answer without reading the same logs again.
    const head = { covered: 0, scanned: 0, candidates: 0, active: 0, errors: 0 }
    let scanned = 0
    let eventsRead = 0
    let budgetExceeded = false

    // Batches bound both the number of parsed logs alive at once and how far the
    // read may run past the total-event budget, so a pathological corpus cannot
    // be read further than a sequential scan would have read it.
    for (let offset = 0; offset < queue.length && !budgetExceeded; offset += READ_CONCURRENCY) {
      const readings = await readBatch(sessionQuery, queue.slice(offset, offset + READ_CONCURRENCY), scan.method)
      for (let index = 0; index < readings.length; index += 1) {
        const queueIndex = offset + index
        const inHead = queueIndex < SUMMARY_SCAN_LIMIT
        if (inHead) head.covered = queueIndex + 1
        const reading = readings[index]
        if (reading.skipped === true) continue
        if (reading.error !== undefined) {
          errors.push(reading.error)
          if (inHead) head.errors += 1
          continue
        }
        const { sessionId, status, record, analysis } = reading
        const header = record?.header
        scanned += 1
        eventsRead += analysis.eventCount
        if (inHead) head.scanned += 1
        if (analysis.openTurn !== null && status === 'running') {
          active.push({
            sessionId,
            title: analysis.title,
            live: record?.live === true,
            status,
            turn: analysis.openTurn,
            step: analysis.openStep,
            lastEventAt: isoTime(analysis.lastEvent?.time),
            lastEventType: analysis.lastEvent?.type ?? null,
          })
          if (inHead) head.active += 1
        } else if (analysis.candidate) {
          candidates.push({
            sessionId,
            title: analysis.title,
            live: record?.live === true,
            persisted: record?.persisted === true,
            cwd: typeof header?.cwd === 'string' ? header.cwd : null,
            parentSession: typeof header?.parentSession === 'string' ? header.parentSession : null,
            origin: typeof header?.origin === 'string' ? header.origin : null,
            agentPreset: typeof header?.agentPreset === 'string' ? header.agentPreset : null,
            confidence: analysis.confidence,
            recommendation: analysis.recommendation,
            signals: analysis.signals,
            interruptedAt: isoTime(analysis.lastEvent?.time),
            lastEvent: analysis.lastEvent === null
              ? null
              : {
                seq: analysis.lastEvent.seq ?? null,
                type: analysis.lastEvent.type ?? null,
                time: isoTime(analysis.lastEvent.time),
              },
            turn: analysis.finalTurn,
            openTurn: analysis.openTurn,
            openStep: analysis.openStep,
            lastTurnEndReason: analysis.lastTurnEndKind,
            liveness: status,
            tools: analysis.tools,
            toolsSource: analysis.toolsSource,
            unknownCallCount: analysis.unknownCallCount,
            pendingCallCount: analysis.pendingCallCount,
            lastUserMessage: analysis.lastUserMessage,
            evidence: analysis.evidence,
            evidenceTruncated: analysis.evidenceTruncated,
            suggestion: suggestionFor(analysis.recommendation, analysis.tools),
            eventCount: analysis.eventCount,
          })
          if (inHead) head.candidates += 1
        }
        if (eventsRead > MAX_TOTAL_EVENTS) {
          budgetExceeded = true
          break
        }
      }
    }

    const generatedAt = new Date().toISOString()
    // A complete, unbudgeted pass over the first ten records is the same work a
    // ten-session summary scan does; keep its counts for the summary lifetime.
    if (!budgetExceeded && head.covered === Math.min(SUMMARY_SCAN_LIMIT, all.length)) {
      summarySeedCache.set(SUMMARY_SEED_KEY, {
        at: generatedAt,
        total: all.length,
        scanned: head.scanned,
        candidates: head.candidates,
        active: head.active,
        errors: head.errors,
        truncated: all.length > SUMMARY_SCAN_LIMIT,
      })
    }
    const result = {
      available: true,
      generatedAt,
      limit,
      total: all.length,
      scanned,
      eventsRead,
      truncated: all.length > queue.length,
      budgetExceeded,
      candidates,
      candidateCount: candidates.length,
      active,
      errors,
      capabilities: { scan, resume },
      policy: POLICY,
    }
    result.audit = await recordAudit(result)
    return result
  }

  /**
   * Append one scan record. Never stores a session body, message text, or
   * credential — only counts and the outcome.
   * @param {Record<string, any>} result
   */
  async function recordAudit(result) {
    try {
      await core.storage.audit({
        op: 'recovery.scan',
        target: 'sessions',
        result: result.available === true ? 'ok' : 'error',
        detail: `scanned=${String(result.scanned ?? 0)} candidates=${String(result.candidateCount ?? 0)} limit=${String(result.limit ?? 0)}`,
      })
      return { recorded: true, path: core.storage?.paths?.audit ?? null }
    } catch (error) {
      // Audit is best-effort; a storage failure must not hide scan results.
      return { recorded: false, reason: util.redact(errorMessage(error), 160) }
    }
  }

  /**
   * One cached scan. Concurrent callers with the same limit share one scan, so
   * overlapping page loads never read the same session logs twice.
   * @param {number} limit
   * @param {boolean} refresh
   * @returns {Promise<Record<string, any>>}
   */
  async function scanValue(limit, refresh) {
    const resolved = await scanCache.resolve(scanKey(limit), () => scanSessions({ limit }), {
      force: refresh,
      shouldCache: scanCacheable,
    })
    return withCacheMeta(resolved)
  }

  /**
   * Counts of the ten most recent sessions, shaped like a scan result so the
   * summary reads one interface on both paths.
   * @returns {Record<string, any> | null}
   */
  function summarySeed() {
    const seed = summarySeedCache.get(SUMMARY_SEED_KEY)
    if (seed === undefined || seed === null || typeof seed !== 'object') return null
    return {
      available: true,
      generatedAt: seed.at,
      limit: SUMMARY_SCAN_LIMIT,
      total: seed.total,
      scanned: seed.scanned,
      candidateCount: seed.candidates,
      active: new Array(seed.active).fill(null),
      errors: new Array(seed.errors).fill(null),
      truncated: seed.truncated === true,
      seeded: true,
    }
  }

  /**
   * Summary counts derived from the ten most recent sessions and kept for a
   * minute, so the navigation badge and the overview do not rescan on every
   * render. A recent wide scan already classified the same ten sessions, so its
   * seed answers the summary without reading those logs again; `refresh` always
   * runs a real ten-session scan.
   * @param {boolean} refresh
   * @returns {Promise<Record<string, any>>}
   */
  async function summaryValue(refresh) {
    const resolved = await summaryCache.resolve('recovery.summary', async () => {
      const seed = refresh ? null : summarySeed()
      if (seed !== null) return seed
      const scan = await scanCache.resolve(scanKey(SUMMARY_SCAN_LIMIT), () => scanSessions({ limit: SUMMARY_SCAN_LIMIT }), {
        force: refresh,
        shouldCache: scanCacheable,
      })
      return scan.value
    }, { force: refresh })
    return resolved.value
  }


  /**
   * Effective automatic-continuation settings: the deployment gate
   * (`config.autoContinue`) and the user switch (`state.settings`) both have to
   * agree, and the mode comes from the user's saved choice, falling back to the
   * deployment default.
   * @returns {Promise<{ enabled: boolean, mode: 'off' | 'notify' | 'auto', configEnabled: boolean }>}
   */
  async function autoContinueSettings() {
    let state = {}
    try {
      state = await core.storage.readState()
    } catch {
      state = {}
    }
    const settings = state !== null && typeof state === 'object' && typeof state.settings === 'object' && state.settings !== null ? state.settings : {}
    const stored = typeof settings.autoContinue === 'boolean' ? settings.autoContinue : undefined
    const storedMode = typeof settings.autoContinueMode === 'string' ? settings.autoContinueMode : undefined
    const configEnabled = core.config?.autoContinue === true
    const enabled = configEnabled && stored === true
    const mode = enabled ? (storedMode ?? (typeof core.config?.autoContinueMode === 'string' ? core.config.autoContinueMode : 'off')) : 'off'
    return { enabled, mode: mode === 'notify' || mode === 'auto' ? mode : 'off', configEnabled }
  }

  /** @returns {Promise<Record<string, any>>} the resume document (never throws) */
  async function readResumeDoc() {
    let state = {}
    try {
      state = await core.storage.readState()
    } catch {
      state = {}
    }
    const doc = state !== null && typeof state === 'object' ? state[RESUME_STATE_KEY] : undefined
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      return { version: RESUME_VERSION, bootId: null, lastPassAt: null, lastPass: null, sessions: {} }
    }
    const sessions = typeof doc.sessions === 'object' && doc.sessions !== null && !Array.isArray(doc.sessions) ? doc.sessions : {}
    return {
      version: RESUME_VERSION,
      bootId: typeof doc.bootId === 'string' ? doc.bootId : null,
      lastPassAt: typeof doc.lastPassAt === 'string' ? doc.lastPassAt : null,
      lastPass: doc.lastPass !== null && typeof doc.lastPass === 'object' ? doc.lastPass : null,
      sessions,
    }
  }

  /**
   * Persist one resume pass. Serialised by the plugin's cross-process lock so two
   * DSH instances cannot both decide a session is eligible.
   * @param {(doc: Record<string, any>) => Record<string, any>} mutate
   */
  async function writeResumeDoc(mutate) {
    const doc = await readResumeDoc()
    const next = mutate({ ...doc, sessions: { ...doc.sessions } }) ?? doc
    const recordCount = Object.keys(next.sessions).length
    if (recordCount > MAX_RESUME_RECORDS) {
      const entries = Object.entries(next.sessions).sort((a, b) => String(b[1]?.lastAttemptAt ?? '').localeCompare(String(a[1]?.lastAttemptAt ?? '')))
      next.sessions = Object.fromEntries(entries.slice(0, MAX_RESUME_RECORDS))
    }
    // `updateState` already takes the state lock; nesting `withLock('state')`
    // around it deadlocks the in-process promise chain.
    await core.storage.updateState((state) => {
      state[RESUME_STATE_KEY] = next
      return state
    })
    return next
  }

  /** @returns {boolean} true when the module's boot id differs from the stored one */
  function isNewBoot(doc) {
    return doc.bootId !== BOOT_ID
  }

  /**
   * P2 automatic continuation: one bounded pass over the scan candidates. In
   * `notify` mode it records what it found and writes nothing; in `auto` mode it
   * continues up to `autoContinueMaxPerPass` sessions with a stable request id.
   * @param {{ trigger: 'boot' | 'manual', mode?: 'off' | 'notify' | 'auto' }} input
   * @returns {Promise<Record<string, unknown>>}
   */
  async function runAutoContinuePass(input) {
    const settings = await autoContinueSettings()
    const mode = input.mode ?? settings.mode
    const startedAt = new Date().toISOString()
    const continuation = continuationCapability()
    const base = {
      available: true,
      trigger: input.trigger,
      mode,
      enabled: settings.enabled,
      configEnabled: settings.configEnabled,
      continuation,
      startedAt,
    }
    if (mode === 'off') {
      return { ...base, ran: false, reason: '自动续跑已关闭', counts: { scanned: 0, candidates: 0, continued: 0, skipped: 0, failed: 0 } }
    }
    if (!continuation.available) {
      return { ...base, ran: false, reason: '宿主未提供续跑接口', counts: { scanned: 0, candidates: 0, continued: 0, skipped: 0, failed: 0 } }
    }
    const doc = await readResumeDoc()
    const now = Date.now()
    const cfg = core.config ?? {}
    const maxAttempts = Math.max(1, Number(cfg.autoContinueMaxAttempts) || 2)
    const cooldownMs = Math.max(60_000, Number(cfg.autoContinueCooldownMs) || 120_000)
    const staleMs = Math.max(60_000, Number(cfg.autoContinueStaleMs) || 300_000)
    const maxPerPass = Math.max(1, Number(cfg.autoContinueMaxPerPass) || 3)
    const promptText = typeof cfg.autoContinuePrompt === 'string' && cfg.autoContinuePrompt.trim().length > 0
      ? cfg.autoContinuePrompt.trim().slice(0, 200)
      : CONTINUE_TEXT

    const scan = await scanValue(DEFAULT_LIMIT, true)
    if (scan.available !== true) {
      return { ...base, ran: false, reason: scan.reason ?? '扫描不可用', counts: { scanned: 0, candidates: 0, continued: 0, skipped: 0, failed: 0 } }
    }
    const candidates = Array.isArray(scan.candidates) ? scan.candidates : []
    const counts = { scanned: scan.scanned ?? 0, candidates: candidates.length, continued: 0, skipped: 0, failed: 0 }
    /** @type {Array<Record<string, unknown>>} */
    const decisions = []
    /** @type {Array<{ sessionId: string, requestId: string, text: string }>} */
    const planned = []
    const controller = service('sessionController')

    for (const candidate of candidates) {
      const sessionId = String(candidate.sessionId ?? '')
      const decision = resumeDecision(candidate, continuation)
      const record = doc.sessions[sessionId]
      const lastSeq = candidate.lastEvent?.seq ?? 0
      const turn = candidate.turn ?? 0
      let code = decision.code
      let reason = decision.reason
      if (decision.eligible) {
        if (record !== undefined && record.lastEventSeq !== lastSeq) {
          // The session moved on since the last pass: never continue stale work.
          code = 'progressed'
          reason = '会话在上次检测后已有新进展'
        } else if (record !== undefined && typeof record.nextEligibleAt === 'string' && Date.parse(record.nextEligibleAt) > now) {
          code = 'cooldown'
          reason = `上次尝试后仍在冷却（到 ${record.nextEligibleAt}）`
        } else if (record !== undefined && record.bootId === BOOT_ID && Number(record.attempts ?? 0) >= maxAttempts) {
          code = 'attempts'
          reason = `本次启动已尝试 ${String(record.attempts)} 次，达到上限`
        } else if (typeof candidate.interruptedAt === 'string' && now - Date.parse(candidate.interruptedAt) < staleMs) {
          code = 'too-fresh'
          reason = '中断时间太近，可能仍在运行'
        }
      }
      const eligible = decision.eligible && code === 'ready'
      decisions.push({ sessionId, title: candidate.title ?? null, turn, lastEventSeq: lastSeq, code, reason, eligible })
      if (!eligible) {
        counts.skipped += 1
        continue
      }
      if (mode === 'notify') {
        counts.skipped += 0
        continue
      }
      if (planned.length >= maxPerPass) {
        counts.skipped += 1
        continue
      }
      planned.push({ sessionId, turn, lastSeq })
    }

    // notify mode records what it saw and stops before any write.
    const nextRecords = { ...doc.sessions }
    if (mode === 'notify') {
      // Record every candidate, not just the eligible ones: the table has to
      // explain the skipped count it prints next to it.
      for (const decision of decisions) {
        nextRecords[decision.sessionId] = {
          sessionId: decision.sessionId,
          turn: decision.turn,
          lastEventSeq: decision.lastEventSeq,
          status: decision.eligible ? 'detected' : 'skipped',
          attempts: Number(doc.sessions[decision.sessionId]?.attempts ?? 0),
          bootId: BOOT_ID,
          lastAttemptAt: doc.sessions[decision.sessionId]?.lastAttemptAt ?? null,
          nextEligibleAt: doc.sessions[decision.sessionId]?.nextEligibleAt ?? null,
          reason: decision.eligible ? null : String(decision.reason || decision.code || ''),
        }
      }
    } else {
      for (const item of planned) {
        const attempts = Number(doc.sessions[item.sessionId]?.attempts ?? 0) + 1
        const requestId = `acc-auto-${util.sha256Hex(`${item.sessionId}:${item.lastSeq}:${item.turn}`).slice(0, 32)}`
        try {
          const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(30_000) : undefined
          await controller.prompt({ requestId, sessionId: item.sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] }, signal)
          counts.continued += 1
          nextRecords[item.sessionId] = {
            sessionId: item.sessionId,
            turn: item.turn,
            lastEventSeq: item.lastSeq,
            status: 'continued',
            attempts,
            bootId: BOOT_ID,
            lastAttemptAt: new Date().toISOString(),
            nextEligibleAt: new Date(now + cooldownMs).toISOString(),
            reason: null,
          }
        } catch (error) {
          const name = typeof error?.code === 'string' ? error.code : errorCode(error)
          const busy = /writer-held|agent-busy|session\/busy/.test(name)
          counts.failed += busy ? 0 : 1
          if (busy) counts.skipped += 1
          nextRecords[item.sessionId] = {
            sessionId: item.sessionId,
            turn: item.turn,
            lastEventSeq: item.lastSeq,
            status: busy ? 'skipped' : 'failed',
            attempts,
            bootId: BOOT_ID,
            lastAttemptAt: new Date().toISOString(),
            nextEligibleAt: new Date(now + cooldownMs).toISOString(),
            reason: util.redact(String(name || errorMessage(error)).slice(0, 80), 80),
          }
        }
      }
    }

    const finishedAt = new Date().toISOString()
    const lastPass = {
      at: finishedAt,
      trigger: input.trigger,
      mode,
      counts,
      decisions: decisions.slice(0, 50),
    }
    await writeResumeDoc((current) => ({ ...current, bootId: BOOT_ID, lastPassAt: finishedAt, lastPass, sessions: nextRecords }))
    await core.storage.audit({
      op: 'recovery.autoContinue',
      target: input.trigger,
      result: mode === 'notify' ? 'observed' : counts.failed > 0 ? 'partial' : 'ok',
      detail: `mode=${mode} candidates=${String(counts.candidates)} continued=${String(counts.continued)} skipped=${String(counts.skipped)} failed=${String(counts.failed)}`,
    })
    return { ...base, ran: true, finishedAt, counts, decisions, lastPass }
  }

  /** Continuation state for the page: settings, last pass and per-session records. */
  async function autoContinueStatus() {
    const settings = await autoContinueSettings()
    const doc = await readResumeDoc()
    const records = Object.values(doc.sessions ?? {}).slice(0, MAX_RESUME_RECORDS)
    return {
      available: true,
      enabled: settings.enabled,
      configEnabled: settings.configEnabled,
      mode: settings.mode,
      bootId: BOOT_ID,
      newBoot: isNewBoot(doc),
      lastPass: doc.lastPass ?? null,
      lastPassAt: doc.lastPassAt ?? null,
      records,
      policy: {
        maxAttempts: core.config?.autoContinueMaxAttempts ?? 2,
        cooldownMs: core.config?.autoContinueCooldownMs ?? 120_000,
        staleMs: core.config?.autoContinueStaleMs ?? 300_000,
        turnTimeoutMs: core.config?.autoContinueTurnTimeoutMs ?? 600_000,
        maxPerPass: core.config?.autoContinueMaxPerPass ?? 3,
        prompt: core.config?.autoContinuePrompt ?? CONTINUE_TEXT,
      },
      continuation: continuationCapability(),
      note: settings.enabled
        ? settings.mode === 'auto'
          ? '每次宿主启动扫描一次：只续跑崩溃中断且闲置的会话，最多若干条，带退避与尝试上限；不自动批准任何审批'
          : '只记录候选，不续跑；切到 auto 才会真正追加消息'
        : '自动续跑未开启：插件不会写入任何会话',
    }
  }

  return {
    id: 'recovery',
    title: 'nav.recovery',
    order: 90,
    requires: ['sessionQuery'],
    /** Module defaults; a numeric `config.cacheTtlMs` overrides the scan lifetime. */
    cacheDefaults: Object.freeze({ cacheTtlMs: SCAN_TTL_MS, cacheSummaryTtlMs: SUMMARY_CACHE_MS, cacheMaxEntries: CACHE_MAX_ENTRIES }),
    /** Cache instances, exposed for the performance tests and operator probes. */
    caches: { scan: scanCache, summary: summaryCache, summarySeed: summarySeedCache },
    async init() {
      // Warm the default page scan (the 30-session view) in the background; the
      // log read is bounded by the scan itself. A failed warm-up only logs and
      // the first request computes, so the probe never reports the warm-up.
      if (scanTtlMs > 0) {
        scheduleWarmup(() => scanValue(DEFAULT_LIMIT, false).catch((error) => {
          try {
            core.log?.warn?.(`recovery prewarm failed: ${util.redact(errorMessage(error), 160)}`)
          } catch {
            // A logger failure must not turn into an unhandled rejection.
          }
        }))
      }
      // Automatic continuation runs once per boot, after the host settled. The
      // timer is unref'd so it never keeps the process alive on its own.
      const timer = setTimeout(() => {
        void autoContinueSettings()
          .then((settings) => (settings.enabled && settings.mode !== 'off' ? runAutoContinuePass({ trigger: 'boot' }) : null))
          .catch((error) => {
            try {
              core.log?.warn?.(`recovery auto-continue failed: ${util.redact(errorMessage(error), 160)}`)
            } catch {
              // Logging must not turn a background failure into a rejection.
            }
          })
      }, AUTO_FIRST_PASS_DELAY_MS)
      if (typeof timer.unref === 'function') timer.unref()
      try {
        core.ctx.effect(() => () => clearTimeout(timer), 'acc: recovery auto-continue timer')
      } catch {
        // An older context without effect() still gets the unref'd timer.
      }
    },
    probe: () => {
      const scan = scanCapability()
      if (!scan.available) return { state: 'BLOCKED', detail: scan.reason }
      return {
        state: 'PARTIAL',
        detail: scan.detail.length > 0 ? scan.detail : '只读检测；不做恢复/续跑动作，继续对话需用户在原生会话界面操作',
      }
    },
    methods: {
      /** Automatic-continuation switch, policy and last pass (state + config). */
      'recovery.autoContinue.get': () => autoContinueStatus(),
      /**
       * Turn the automatic continuation on/off and pick its mode. Writes the
       * plugin's own settings only; no session is touched here.
       * @param {unknown} params
       */
      'recovery.autoContinue.set': async (params) => {
        const p = util.paramsObject(params)
        const enabled = util.boolParam(p, 'enabled', false)
        const mode = typeof p.mode === 'string' ? p.mode : undefined
        if (mode !== undefined && mode !== 'off' && mode !== 'notify' && mode !== 'auto') {
          throw errors.badRequest('mode 必须是 off / notify / auto')
        }
        await core.storage.updateState((state) => {
          const settings = state.settings !== null && typeof state.settings === 'object' ? state.settings : {}
          settings.autoContinue = enabled
          if (mode !== undefined) settings.autoContinueMode = mode
          state.settings = settings
          return state
        })
        await core.storage.audit({ op: 'recovery.autoContinue.set', target: 'settings', result: 'ok', detail: `enabled=${String(enabled)} mode=${String(mode ?? 'unchanged')}` })
        return await autoContinueStatus()
      },
      /**
       * Run one pass now. `notify` writes nothing; `auto` writes session logs, so
       * it requires `confirm:true` when the caller forces the auto mode.
       * @param {unknown} params
       */
      'recovery.autoContinue.run': async (params) => {
        const p = util.paramsObject(params)
        const requested = typeof p.mode === 'string' ? p.mode : undefined
        if (requested !== undefined && requested !== 'off' && requested !== 'notify' && requested !== 'auto') {
          throw errors.badRequest('mode 必须是 off / notify / auto')
        }
        const settings = await autoContinueSettings()
        const mode = requested ?? settings.mode
        if (mode === 'auto' && p.confirm !== true) {
          throw errors.badRequest('auto 模式会写入会话日志：需要 confirm:true', { hint: '先用 notify 模式预览候选，再确认自动续跑' })
        }
        if (!settings.enabled && requested === undefined) {
          throw errors.conflict('自动续跑未开启', { hint: '先调用 recovery.autoContinue.set 打开开关' })
        }
        return await runAutoContinuePass({ trigger: 'manual', mode })
      },
      /** Read-only interruption scan; every real scan audits counts, never content. */
      'recovery.scan': async (params) => {
        const p = util.paramsObject(params)
        const limit = Math.trunc(util.numParam(p, 'limit', { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT }))
        const refresh = util.boolParam(p, 'refresh', false)
        return scanValue(limit, refresh)
      },
      /**
       * Read-only continuation plan: which scanned candidates could be continued
       * from the plugin, and why the others could not. Never writes.
       * @param {unknown} params
       */
      'recovery.resumePlan': async (params) => {
        const p = util.paramsObject(params)
        const limit = Math.trunc(util.numParam(p, 'limit', { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT }))
        const refresh = util.boolParam(p, 'refresh', false)
        const continuation = continuationCapability()
        const scan = await scanValue(limit, refresh)
        if (scan.available !== true) {
          return {
            ...unavailable(scan.reason ?? '扫描不可用', scan.hint),
            continuation,
            generatedAt: new Date().toISOString(),
            policy: POLICY,
          }
        }
        const candidates = Array.isArray(scan.candidates) ? scan.candidates : []
        const rows = candidates.map((candidate) => {
          const decision = resumeDecision(candidate, continuation)
          return {
            sessionId: String(candidate.sessionId ?? ''),
            title: candidate.title === null || candidate.title === undefined ? null : String(candidate.title),
            confidence: candidate.confidence ?? null,
            recommendation: candidate.recommendation ?? null,
            turn: candidate.turn ?? null,
            lastEventSeq: candidate.lastEvent?.seq ?? null,
            lastEventType: candidate.lastEvent?.type ?? null,
            interruptedAt: candidate.interruptedAt ?? null,
            live: candidate.live === true,
            liveness: candidate.liveness ?? 'unknown',
            parentSession: candidate.parentSession ?? null,
            unknownCallCount: candidate.unknownCallCount ?? 0,
            eligible: decision.eligible,
            code: decision.code,
            reason: decision.reason,
          }
        })
        const eligible = rows.filter((row) => row.eligible)
        return {
          available: true,
          continuation,
          generatedAt: new Date().toISOString(),
          policy: POLICY,
          scanned: scan.scanned,
          total: scan.total,
          candidates: rows,
          eligibleCount: eligible.length,
          ineligibleCount: rows.length - eligible.length,
          text: CONTINUE_TEXT,
          note: continuation.available
            ? '只有「崩溃中断的 turn/end{interrupted}」且当前不在运行的会话可续跑；续跑追加新轮，需要 confirm:true'
            : '宿主未提供续跑接口：本页只显示候选，续跑请在原生会话界面操作',
        }
      },
      /**
       * Continue one session once, on an explicit user action. Writes the session
       * log (a new user turn) and spends one model call; `confirm:true` is required.
       * @param {unknown} params
       */
      'recovery.resumeOnce': async (params) => {
        const p = util.paramsObject(params)
        const sessionId = util.strParam(p, 'sessionId', { max: 200 })
        if (p.confirm !== true) {
          throw errors.badRequest('续跑会写入会话日志并产生一次模型调用：需要 confirm:true', {
            hint: '先看 recovery.resumePlan 的候选与原因，再确认续跑',
          })
        }
        const continuation = continuationCapability()
        if (!continuation.available) {
          throw errors.notReady('宿主未提供续跑接口', { hint: '本版本无法在插件内续跑，请在原生会话界面继续' })
        }
        const text = (() => {
          const custom = typeof p.text === 'string' ? p.text.trim() : ''
          if (custom.length > 200) throw errors.badRequest('text 超过 200 字符')
          return custom.length > 0 ? custom : CONTINUE_TEXT
        })()
        const limit = Math.trunc(util.numParam(p, 'limit', { min: 1, max: MAX_LIMIT, fallback: DEFAULT_LIMIT }))
        const scan = await scanValue(limit, false)
        if (scan.available !== true) throw errors.notReady(scan.reason ?? '扫描不可用', { hint: scan.hint })
        const candidates = Array.isArray(scan.candidates) ? scan.candidates : []
        const candidate = candidates.find((entry) => String(entry.sessionId ?? '') === sessionId)
        if (candidate === undefined) {
          throw errors.notFound('该会话不在当前续跑候选里', { hint: '刷新扫描后重试；只有崩溃中断的会话是候选' })
        }
        const decision = resumeDecision(candidate, continuation)
        if (!decision.eligible) throw errors.conflict(`该会话当前不可续跑：${decision.reason}`, { hint: '等会话空闲或由用户主动在原生界面继续' })
        const lastSeq = candidate.lastEvent?.seq ?? 0
        const turn = candidate.turn ?? 0
        const requestId = `acc-resume-${util.sha256Hex(`${sessionId}:${lastSeq}:${turn}`).slice(0, 32)}`
        const controller = service('sessionController')
        const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(30_000) : undefined
        try {
          const value = await controller.prompt({ requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] }, signal)
          await core.storage.audit({ op: 'recovery.resume', target: sessionId, result: 'ok', detail: `manual turn=${String(turn)}` })
          return {
            ok: true,
            accepted: value !== null && typeof value === 'object' && value.accepted === true,
            sessionId,
            requestId,
            text,
            turn,
            mode: 'queue',
            note: '已进入会话收件箱：宿主会先修补中断尾巴，再以新的用户轮继续；审批与权限照常生效',
          }
        } catch (error) {
          const code = typeof error?.code === 'string' ? error.code : ''
          const hint = typeof error?.hint === 'string' ? error.hint : ''
          try {
            await core.storage.audit({ op: 'recovery.resume', target: sessionId, result: 'failed', detail: util.redact(code || errorMessage(error), 160) })
          } catch {
            // Auditing must never replace the real failure.
          }
          if (/writer-held|agent-busy|session\/busy/.test(code)) {
            throw errors.conflict('会话正被其他进程、子代理或原生界面占用', { hint: hint || '关闭其他正在续跑的窗口后重试' })
          }
          throw errors.notReady('续跑请求被宿主拒绝', { hint: util.redact(hint || errorMessage(error), 200) })
        }
      },
      /** Candidate count plus scan/resume capability for Overview and Diagnostics. */
      'recovery.summary': async (params) => {
        const refresh = util.boolParam(util.paramsObject(params), 'refresh', false)
        const scan = scanCapability()
        const resume = resumeCapability()
        const base = {
          generatedAt: new Date().toISOString(),
          scan,
          resume,
          policy: POLICY,
        }
        if (!scan.available) {
          return { ...base, available: false, candidates: unavailable(scan.reason, scan.hint), lastScan: null }
        }
        try {
          const result = await summaryValue(refresh)
          if (result.available !== true) {
            return { ...base, available: true, candidates: unavailable(result.reason ?? '扫描不可用', result.hint), lastScan: null }
          }
          return {
            ...base,
            available: true,
            candidates: { available: true, value: result.candidateCount },
            lastScan: {
              at: result.generatedAt,
              scanned: result.scanned,
              candidates: result.candidateCount,
              active: Array.isArray(result.active) ? result.active.length : 0,
              errors: Array.isArray(result.errors) ? result.errors.length : 0,
              truncated: result.truncated === true,
              limit: result.limit,
            },
          }
        } catch (error) {
          return {
            ...base,
            available: true,
            candidates: unavailable('扫描会话失败', util.redact(errorMessage(error), 160)),
            lastScan: null,
          }
        }
      },
      /** Recent recovery audit records from the plugin's own ledger (never session bodies). */
      'recovery.audit': async (params) => {
        const p = util.paramsObject(params)
        const limit = Math.trunc(util.numParam(p, 'limit', { min: 1, max: 200, fallback: AUDIT_SCAN_LIMIT }))
        const auditPath = core.storage?.paths?.audit
        if (typeof auditPath !== 'string') return unavailable('插件存储尚未初始化', '重启宿主或检查插件存储目录权限')
        let text
        try {
          text = await readFile(auditPath, 'utf8')
        } catch (error) {
          if (errorCode(error) === 'ENOENT') {
            return { available: true, path: auditPath, entries: [], total: 0, note: '尚无审计记录；每次扫描会追加一条（不含会话正文）' }
          }
          return unavailable('读取审计文件失败', util.redact(errorMessage(error), 160))
        }
        const entries = []
        const lines = text.split('\n')
        for (let index = lines.length - 1; index >= 0 && entries.length < limit; index -= 1) {
          const line = lines[index]
          if (line.length === 0 || !line.includes('"op":"recovery.')) continue
          try {
            const record = JSON.parse(line)
            if (record !== null && typeof record === 'object' && typeof record.op === 'string' && record.op.startsWith('recovery.')) entries.push(record)
          } catch {
            // A torn trailing audit line is skipped; the append-only ledger is unaffected.
          }
        }
        return {
          available: true,
          path: auditPath,
          entries,
          total: entries.length,
          note: '审计只记录操作与计数，不含会话正文；最多返回最近 ' + String(limit) + ' 条',
        }
      },
    },
  }
}
