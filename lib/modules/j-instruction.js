/**
 * J · Instruction preview — what the model actually received.
 *
 * Two read-only views of the same instruction surface:
 * - `files`: module A's render of the discovered instruction chain in the host's
 *   own format (`agents.render`), available without a session;
 * - `session`: the durable `user/message` events whose `source.kind` is
 *   `agent-instructions`, which is the exact text the host injected.
 *
 * This module never writes an instruction file, never executes a tool, never
 * appends a session event and never calls `agents.save`. Host capabilities are
 * read on demand and a missing source degrades to `{ available: false, reason }`
 * instead of fabricating data.
 * @module dsh-agent-control-center/modules/instruction
 */

/** Sibling modules are called through the registry; a slow one must not stall the page. */
const SIBLING_TIMEOUT_MS = 15000
/** Sentinel resolved by the sibling timeout race. */
const SIBLING_TIMEOUT = Symbol('instruction-sibling-timeout')
/** Single-response ceiling: the HTTP layer must never receive a larger body. */
const RESPONSE_MAX_BYTES = 2 * 1024 * 1024
/** JSON envelope estimate reserved while clipping one item's text. */
const ITEM_ENVELOPE_BYTES = 96
/** Halving passes allowed by the final serialized-size guards. */
const MAX_CLIP_PASSES = 12
/** Remote failure messages are bounded before they enter a hint. */
const ERROR_HINT_MAX = 160
/** One instruction-size sample is recorded at most this often per working directory. */
const TREND_MIN_INTERVAL_MS = 10 * 60 * 1000
/** Samples kept in `state.json`; the cap is on the whole ledger, oldest dropped first. */
const TREND_MAX_SAMPLES = 500
/** Samples older than this are pruned; the page groups them by local day. */
const TREND_RETENTION_DAYS = 180

/** @param {unknown} value @returns {number} */
function byteLength(value) {
  return Buffer.byteLength(String(value ?? ''), 'utf8')
}

/** @param {unknown} value @returns {number} */
function jsonBytes(value) {
  return byteLength(JSON.stringify(value))
}

/**
 * Trim a UTF-8 string without splitting a code point.
 * @param {string} value
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8(value, maxBytes) {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  let end = Math.max(0, Math.trunc(maxBytes))
  while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

/**
 * Session events carry `time` in epoch milliseconds; pages read ISO strings.
 * @param {unknown} value
 * @returns {string | null}
 */
function isoTime(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  try {
    return new Date(value).toISOString()
  } catch {
    return null
  }
}

/** @param {unknown} value @returns {number | null} */
function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** @param {unknown} value @returns {string | null} */
function textOrNull(value) {
  return typeof value === 'string' ? value : null
}

/** @param {unknown} value @returns {string | null} */
function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * @param {Record<string, any>} core
 */
/**
 * Append one instruction-size sample to the plugin's own state document.
 *
 * Sampling is throttled per working directory so a page that refreshes often
 * cannot bloat `state.json`, and the ledger is pruned by age and count inside
 * the same atomic read-modify-write that stores it. Failures are reported to
 * the caller but never break the read-only view being displayed.
 *
 * @param {Record<string, any>} storage plugin storage (`core.storage`)
 * @param {{ cwd: string | null, projectRoot: string | null, userGlobalBytes: number, projectBytes: number, totalBytes: number, maxBytes: number | null, exact: boolean }} sample
 * @returns {Promise<{ recorded: boolean, reason?: string }>}
 */
async function appendTrendSample(storage, sample) {
  if (typeof storage?.updateState !== 'function') return { recorded: false, reason: '插件存储不可用' }
  const at = Date.now()
  /** @type {{ recorded: boolean, reason?: string }} */
  let outcome = { recorded: false }
  try {
    if (typeof storage.ensureLayout === 'function') await storage.ensureLayout()
    await storage.updateState((/** @type {Record<string, any>} */ state) => {
      const current = state.trend !== null && typeof state.trend === 'object' && Array.isArray(state.trend.samples)
        ? state.trend
        : { version: 1, samples: [] }
      const samples = current.samples.filter((/** @type {any} */ entry) => entry !== null && typeof entry === 'object' && Number.isFinite(entry.at))
      const last = samples[samples.length - 1]
      if (last !== undefined && last.cwd === sample.cwd && at - last.at < TREND_MIN_INTERVAL_MS) {
        outcome = { recorded: false, reason: '距上次采样不足 10 分钟' }
        state.trend = { ...current, version: 1, samples }
        return
      }
      samples.push({ at, ...sample })
      const cutoff = at - TREND_RETENTION_DAYS * 24 * 60 * 60 * 1000
      const kept = samples.filter((/** @type {any} */ entry) => entry.at >= cutoff).slice(-TREND_MAX_SAMPLES)
      state.trend = { version: 1, samples: kept }
      outcome = { recorded: true }
    })
  } catch (error) {
    return { recorded: false, reason: `采样失败：${String(/** @type {any} */ (error)?.message ?? error).slice(0, 120)}` }
  }
  return outcome
}

/**
 * Group recorded samples by local calendar day.
 * @param {any[]} samples
 * @param {number} days window size, ending today
 * @returns {{ day: string, samples: number, avgBytes: number, maxBytes: number, lastBytes: number, budget: number | null }[]}
 */
function groupTrendByDay(samples, days) {
  const now = new Date()
  /** @type {Map<string, any[]>} */
  const byDay = new Map()
  for (let index = days - 1; index >= 0; index -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - index)
    byDay.set(dayKey(date), [])
  }
  for (const sample of samples) {
    const date = new Date(sample.at)
    const key = dayKey(date)
    const bucket = byDay.get(key)
    if (bucket !== undefined) bucket.push(sample)
  }
  return [...byDay.entries()].map(([day, entries]) => ({
    day,
    samples: entries.length,
    avgBytes: entries.length === 0 ? 0 : Math.round(entries.reduce((total, entry) => total + (finiteNumber(entry.totalBytes) ?? 0), 0) / entries.length),
    maxBytes: entries.length === 0 ? 0 : Math.max(...entries.map((entry) => finiteNumber(entry.totalBytes) ?? 0)),
    lastBytes: entries.length === 0 ? 0 : finiteNumber(entries[entries.length - 1].totalBytes) ?? 0,
    budget: entries.length === 0 ? null : finiteNumber(entries[entries.length - 1].maxBytes),
  }))
}

/**
 * @param {Date} date
 * @returns {string} `YYYY-MM-DD` in local time, the same key the usage ledger uses
 */
function dayKey(date) {
  const pad = (/** @type {number} */ value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export default function createModule(core) {
  const util = core.util
  const errors = core.errors

  /**
   * Read one host service on demand. A missing service is undefined, never a
   * thrown lookup.
   * @param {string} name
   * @returns {any}
   */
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
   * @returns {{ available: false, reason: string, hint?: string }}
   */
  function unavailable(reason, hint) {
    return { available: false, reason: String(reason), ...(hint === undefined ? {} : { hint: String(hint) }) }
  }

  /**
   * Validate params through the shared helper, then add a page-facing hint on
   * failure so the UI can explain what the method expects.
   * @param {unknown} params
   * @returns {Record<string, unknown>}
   */
  function paramsOf(params) {
    try {
      return util.paramsObject(params)
    } catch (error) {
      throw errors.badRequest(String(error?.message ?? 'params 必须是对象'), {
        hint: '请求参数必须是 JSON 对象；本模块只读取指令内容，不写入任何文件',
        cause: error,
      })
    }
  }

  /**
   * @param {Record<string, unknown>} params
   * @returns {string}
   */
  function sessionIdOf(params) {
    try {
      return util.strParam(params, 'sessionId', { max: 200 })
    } catch (error) {
      throw errors.badRequest(String(error?.message ?? '参数 sessionId 无效'), {
        hint: 'sessionId 取自宿主会话列表；本模块只读取该会话已落盘的指令事件',
        cause: error,
      })
    }
  }

  /**
   * @param {Record<string, unknown>} params
   * @returns {string | undefined}
   */
  function cwdOf(params) {
    if (params.cwd === undefined || params.cwd === null) return undefined
    try {
      return util.strParam(params, 'cwd', { max: 4096 })
    } catch (error) {
      throw errors.badRequest(String(error?.message ?? '参数 cwd 无效'), {
        hint: 'cwd 必须是目录绝对路径；省略时由模块 A 按会话或进程工作目录解析',
        cause: error,
      })
    }
  }

  /**
   * Call a sibling module through the registry instead of importing it.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<{ ok: true, value: unknown } | { ok: false, reason: string, hint?: string, code?: string }>}
   */
  const siblingInflight = new Map()
  async function sibling(method, params = {}, timeoutMs = SIBLING_TIMEOUT_MS) {
    const key = `${method}|${JSON.stringify(params)}|${timeoutMs}`
    if (siblingInflight.has(key)) return siblingInflight.get(key)
    const promise = callSibling(method, params, timeoutMs).finally(() => siblingInflight.delete(key))
    siblingInflight.set(key, promise)
    return promise
  }

  async function callSibling(method, params, timeoutMs) {
    if (core.registry === undefined || typeof core.registry.dispatch !== 'function') {
      return unavailableSibling('模块注册表尚未就绪', method)
    }
    let timer = null
    try {
      const value = await Promise.race([
        core.registry.dispatch(method, params, { internal: true }),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(SIBLING_TIMEOUT), timeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
      if (value === SIBLING_TIMEOUT) {
        return unavailableSibling(`模块 A 响应超时（>${timeoutMs}ms）`, method)
      }
      return { ok: true, value }
    } catch (error) {
      return unavailableSibling(String(error?.message ?? error), stringOrNull(error?.hint) ?? method, stringOrNull(error?.code) ?? undefined)
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  /**
   * @param {string} reason
   * @param {string} [hint]
   * @param {string} [code]
   * @returns {{ ok: false, reason: string, hint?: string, code?: string }}
   */
  function unavailableSibling(reason, hint, code) {
    return { ok: false, reason: String(reason), ...(hint === undefined ? {} : { hint: String(hint) }), ...(code === undefined ? {} : { code }) }
  }

  /** @param {unknown} budget @returns {{ bytes: number | null, renderedBytes: number | null, fits: boolean, files: number | null }} */
  function chainSummary(budget) {
    const record = budget !== null && typeof budget === 'object' ? /** @type {Record<string, any>} */ (budget) : {}
    return {
      bytes: finiteNumber(record.bytes),
      renderedBytes: finiteNumber(record.renderedBytes),
      fits: record.fits === true,
      files: finiteNumber(record.files),
    }
  }

  /**
   * Project one module-A discovery row onto the fields the preview page needs.
   * The whole row stays in module A; text and raw bytes never leave it.
   * @param {unknown} item
   */
  function fileRow(item) {
    const record = item !== null && typeof item === 'object' ? /** @type {Record<string, any>} */ (item) : {}
    return {
      path: textOrNull(record.path),
      displayPath: textOrNull(record.displayPath),
      source: textOrNull(record.source),
      bytes: finiteNumber(record.bytes),
      hash: textOrNull(record.hash),
      inEffectiveChain: record.inEffectiveChain === true,
      deduped: record.deduped === true,
      dedupedBy: textOrNull(record.dedupedBy),
      budgetOmitted: record.budgetOmitted === true,
      budgetTruncated: record.budgetTruncated === true,
    }
  }

  /**
   * Files view: module A's chain discovery, projected to metadata only.
   * @param {string | undefined} cwd
   * @returns {Promise<Record<string, any>>}
   */
  async function chainValue(cwd) {
    const result = await sibling('agents.files', cwd === undefined ? {} : { cwd })
    if (!result.ok) {
      return unavailable(`模块 A 不可用：${result.reason}`, result.hint ?? '请确认 AGENTS.md 模块已加载；本模块不直接读取文件')
    }
    const value = result.value
    if (value === null || typeof value !== 'object' || /** @type {Record<string, any>} */ (value).available !== true) {
      const record = value !== null && typeof value === 'object' ? /** @type {Record<string, any>} */ (value) : {}
      return unavailable(
        textOrNull(record.reason) ?? '模块 A 未返回可用的指令链',
        textOrNull(record.hint) ?? '请在 AGENTS.md 页面确认指令链可读，再回到本页刷新',
      )
    }
    const record = /** @type {Record<string, any>} */ (value)
    const items = Array.isArray(record.items) ? record.items : []
    const payload = {
      available: true,
      cwd: textOrNull(record.cwd) ?? (cwd === undefined ? null : cwd),
      projectRoot: textOrNull(record.projectRoot),
      cwdSource: textOrNull(record.cwdSource),
      budget: {
        maxBytes: finiteNumber(record.budget?.maxBytes),
        source: textOrNull(record.budget?.source),
      },
      chains: {
        userGlobal: chainSummary(record.chains?.userGlobal),
        project: chainSummary(record.chains?.project),
      },
      files: items.map(fileRow),
      warnings: Array.isArray(record.warnings) ? record.warnings.map((warning) => String(warning)) : [],
    }
    return capChainResponse(payload)
  }

  /**
   * Keep a chain response under the single-response ceiling. Dropping rows is
   * only reachable for an unusually large warning list or file set, so it is
   * flagged explicitly instead of silently shrinking the page.
   * @param {Record<string, any>} payload
   */
  function capChainResponse(payload) {
    if (jsonBytes(payload) <= RESPONSE_MAX_BYTES) return payload
    const files = Array.isArray(payload.files) ? payload.files : []
    const warnings = Array.isArray(payload.warnings) ? payload.warnings : []
    const original = files.length + warnings.length
    while (jsonBytes(payload) > RESPONSE_MAX_BYTES && files.length > 0) files.pop()
    while (jsonBytes(payload) > RESPONSE_MAX_BYTES && warnings.length > 0) warnings.pop()
    const kept = files.length + warnings.length
    return kept === original ? payload : { ...payload, truncated: true }
  }

  /**
   * Files view: module A's rendered text, passed through unchanged apart from the
   * `mode` marker and a final size guard.
   * @param {string | undefined} cwd
   * @returns {Promise<Record<string, any>>}
   */
  async function previewValue(cwd) {
    const result = await sibling('agents.render', cwd === undefined ? {} : { cwd })
    if (!result.ok) {
      return {
        available: false,
        mode: 'files',
        cwd: cwd === undefined ? null : cwd,
        reason: `模块 A 不可用：${result.reason}`,
        hint: result.hint === undefined ? '请确认 AGENTS.md 模块已加载；本模块不直接读取或渲染文件' : result.hint,
      }
    }
    const value = result.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return {
        available: false,
        mode: 'files',
        cwd: cwd === undefined ? null : cwd,
        reason: '模块 A 未返回预览结果',
        hint: '请重试；若持续失败，检查 AGENTS.md 页面的指令链读取是否正常',
      }
    }
    /** @type {Record<string, any>} */
    const payload = { .../** @type {Record<string, any>} */ (value), mode: 'files' }
    if (payload.cwd === undefined) payload.cwd = cwd === undefined ? null : cwd
    if (payload.available !== true) {
      payload.available = false
      if (textOrNull(payload.reason) === null) payload.reason = '宿主未返回可用的指令预览'
      if (payload.hint === undefined) payload.hint = '指令预算或文件读取不可用；可查看会话精确视图或 AGENTS.md 页面'
      return payload
    }
    return capPreviewResponse(payload)
  }

  /**
   * Clip a rendered preview only when it would exceed the response ceiling.
   * `truncated` from module A is an array of budget-truncated files, so the
   * clipping flag is separate and the note says the text was shortened here.
   * @param {Record<string, any>} payload
   */
  function capPreviewResponse(payload) {
    let result = payload
    let passes = 0
    while (jsonBytes(result) > RESPONSE_MAX_BYTES && typeof result.text === 'string' && result.text.length > 0 && passes < MAX_CLIP_PASSES) {
      result = {
        ...result,
        text: truncateUtf8(result.text, Math.floor(byteLength(result.text) / 2)),
        exact: false,
        responseTruncated: true,
        note: `${textOrNull(result.note) ?? ''}（响应超过 2 MiB，文本已截断；完整文本请以会话精确视图为准）`,
      }
      passes += 1
    }
    return result
  }

  /**
   * Text blocks of one message, concatenated the way the instruction renderer
   * joins them. A string content is accepted as-is for older logs.
   * @param {unknown} data
   * @returns {string}
   */
  function messageTextOf(data) {
    const content = data !== null && typeof data === 'object' ? /** @type {Record<string, any>} */ (data).content : undefined
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    /** @type {string[]} */
    const parts = []
    for (const block of content) {
      if (block === null || typeof block !== 'object') continue
      const record = /** @type {Record<string, unknown>} */ (block)
      if (record.type !== 'text' || typeof record.text !== 'string') continue
      if (record.text.length > 0) parts.push(record.text)
    }
    return parts.join('\n\n')
  }

  /**
   * Every durable agent-instruction block in event order. Nothing is inferred:
   * only `user/message` events with the exact durable source are kept.
   * @param {readonly any[]} events
   * @returns {Array<{ seq: number, at: string | null, baseline: boolean, bytes: number, text: string, truncated: boolean }>}
   */
  function instructionItems(events) {
    /** @type {Array<{ seq: number, at: string | null, baseline: boolean, bytes: number, text: string, truncated: boolean }>} */
    const items = []
    for (const event of events) {
      if (event === null || typeof event !== 'object') continue
      const record = /** @type {Record<string, any>} */ (event)
      if (record.type !== 'user/message') continue
      const source = record.data?.source
      if (source === null || typeof source !== 'object' || source.kind !== 'agent-instructions') continue
      const text = messageTextOf(record.data)
      items.push({
        seq: typeof record.seq === 'number' ? record.seq : -1,
        at: isoTime(record.time),
        baseline: source.baseline === true,
        bytes: byteLength(text),
        text,
        truncated: false,
      })
    }
    return items
  }

  /**
   * Response budget in event order: the item that crosses 2 MiB is clipped and
   * later items are kept as empty, explicitly `truncated` rows so seq/bytes
   * metadata stays visible. The final serialized-size guard below handles JSON
   * escaping overhead this estimate cannot see.
   * @param {Array<{ seq: number, at: string | null, baseline: boolean, bytes: number, text: string, truncated: boolean }>} items
   */
  function applyOrderedBudget(items) {
    let used = 2
    let exhausted = false
    for (const item of items) {
      if (exhausted) {
        item.text = ''
        item.truncated = true
        used += jsonBytes(item)
        continue
      }
      const size = jsonBytes(item)
      if (used + size <= RESPONSE_MAX_BYTES) {
        used += size
        continue
      }
      exhausted = true
      const remaining = RESPONSE_MAX_BYTES - used
      item.text = remaining > ITEM_ENVELOPE_BYTES ? truncateUtf8(item.text, remaining - ITEM_ENVELOPE_BYTES) : ''
      item.truncated = true
      used += jsonBytes(item)
    }
  }

  /**
   * Record one sample from a files-side payload. Best-effort: a failed write
   * must not break the view the caller is about to render.
   * @param {Record<string, any>} value
   * @returns {Promise<void>}
   */
  async function recordTrend(value) {
    if (value === null || typeof value !== 'object' || value.available !== true) return
    const budget = value.budget !== null && typeof value.budget === 'object' ? value.budget : {}
    const userGlobal = budget.userGlobal !== null && typeof budget.userGlobal === 'object' ? budget.userGlobal : {}
    const project = budget.project !== null && typeof budget.project === 'object' ? budget.project : {}
    try {
      await appendTrendSample(core.storage, {
        cwd: typeof value.cwd === 'string' ? value.cwd : null,
        projectRoot: typeof value.projectRoot === 'string' ? value.projectRoot : null,
        userGlobalBytes: finiteNumber(userGlobal.bytes) ?? 0,
        projectBytes: finiteNumber(project.bytes) ?? 0,
        totalBytes: finiteNumber(value.bytes) ?? 0,
        maxBytes: finiteNumber(budget.maxBytes),
        exact: value.exact === true,
      })
    } catch {
      /* the trend ledger is a nicety; it must never fail the rendered view */
    }
  }

  /**
   * Exact view: replay one logical session log and keep only the durable
   * instruction blocks.
   * @param {Record<string, unknown>} params - already validated by {@link paramsOf}.
   * @returns {Promise<Record<string, any>>}
   */
  async function sessionValue(params) {
    const sessionId = sessionIdOf(params)
    const includeChanges = util.boolParam(params, 'includeChanges', true)
    const sessionQuery = service('sessionQuery')
    if (sessionQuery === undefined || sessionQuery === null || typeof sessionQuery.readSession !== 'function') {
      return { available: false, mode: 'session', reason: '宿主未提供 sessionQuery.readSession' }
    }
    let snapshot
    try {
      snapshot = await sessionQuery.readSession(sessionId)
    } catch (error) {
      throw errors.notFound('无法读取该会话的指令事件', {
        hint: `sessionQuery.readSession 失败：${util.redact(String(error?.message ?? error), ERROR_HINT_MAX)}；会话可能不存在、尚未落盘或日志不可读，本模块不会修改会话`,
      })
    }
    const events = Array.isArray(snapshot?.events) ? snapshot.events : []
    let items = instructionItems(events)
    if (!includeChanges) {
      /** @type {Record<string, any> | null} */
      let lastBaseline = null
      for (const item of items) if (item.baseline) lastBaseline = item
      items = lastBaseline === null ? [] : [lastBaseline]
    }
    applyOrderedBudget(items)
    /** @returns {Record<string, any>} */
    const project = () => ({ available: true, mode: 'session', exact: true, sessionId, items, count: items.length })
    return capSessionResponse(project())
  }

  /**
   * Final serialized-size guard for the session response: halve the last
   * non-empty text, and only drop tail rows if metadata alone still exceeds the
   * ceiling.
   * @param {Record<string, any>} payload
   */
  function capSessionResponse(payload) {
    let result = payload
    let passes = 0
    while (jsonBytes(result) > RESPONSE_MAX_BYTES && passes < MAX_CLIP_PASSES) {
      let trimmed = false
      for (let index = result.items.length - 1; index >= 0; index -= 1) {
        const item = result.items[index]
        if (typeof item.text !== 'string' || item.text.length === 0) continue
        item.text = truncateUtf8(item.text, Math.floor(byteLength(item.text) / 2))
        item.truncated = true
        trimmed = true
        break
      }
      if (!trimmed) break
      result.count = result.items.length
      passes += 1
    }
    while (jsonBytes(result) > RESPONSE_MAX_BYTES && result.items.length > 0) {
      result.items.pop()
      result.count = result.items.length
    }
    return result
  }

  /**
   * Latest committed baseline block; a session without a retained baseline
   * falls back to its last instruction event.
   * @param {readonly Record<string, any>[]} items
   * @returns {Record<string, any> | null}
   */
  function latestBaselineItem(items) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index].baseline === true) return items[index]
    }
    return items.length > 0 ? items[items.length - 1] : null
  }

  /** Files view: the module is FULL only when the host `fs` service is present. */
  function fsReady() {
    const caps = core.caps
    if (caps !== undefined && typeof caps.get === 'function') {
      return caps.get('fs')?.present === true
    }
    const fs = service('fs')
    return fs !== undefined && fs !== null
  }

  return {
    id: 'instruction',
    title: 'nav.instruction',
    order: 40,
    requires: ['fs'],
    async init() {
      // Read-only module: no warm-up, no host probe that could delay activation.
    },
    probe: () => (fsReady()
      ? { state: 'FULL', detail: '' }
      : { state: 'BLOCKED', detail: '宿主未提供 fs 服务，无法读取指令文件' }),
    methods: {
      /** Small capability note for the navigation badge and the Overview page. */
      'instruction.summary': async () => {
        const agents = await sibling('agents.summary')
        const moduleA = agents.ok === true
          && agents.value !== null
          && typeof agents.value === 'object'
          && /** @type {Record<string, any>} */ (agents.value).available === true
        const summary = /** @type {Record<string, any>} */ ({
          available: true,
          exactView: 'session',
          approximationView: 'files',
          moduleA,
          note: '只读：不写入任何指令文件',
        })
        if (moduleA) {
          const maxBytes = /** @type {Record<string, any>} */ (agents.value).bytes?.maxBytes
          summary.budgetMissing = !(typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0)
        }
        return summary
      },
      /** File-side chain metadata projected from module A's discovery. */
      'instruction.chain': async (params) => {
        const p = paramsOf(params)
        return chainValue(cwdOf(p))
      },
      /** File-side rendered text passed through from module A (also samples the size ledger). */
      'instruction.preview': async (params) => {
        const p = paramsOf(params)
        const value = await previewValue(cwdOf(p))
        await recordTrend(value)
        return value
      },
      /**
       * Instruction-size trend: samples recorded whenever a files-side view is
       * produced, grouped by local day. Read-only; nothing here touches an
       * instruction file.
       */
      'instruction.trend': async (params) => {
        const p = paramsOf(params)
        const days = Math.trunc(util.numParam(p, 'days', { min: 1, max: 180, fallback: 30 }))
        /** @type {Record<string, any>} */
        let trend = { version: 1, samples: [] }
        try {
          if (typeof core.storage?.readState === 'function') {
            const state = await core.storage.readState()
            if (state.trend !== null && typeof state.trend === 'object' && Array.isArray(state.trend.samples)) trend = state.trend
          }
        } catch (error) {
          return {
            available: false,
            reason: '读取趋势数据失败',
            hint: util.redact(String(/** @type {any} */ (error)?.message ?? error), ERROR_HINT_MAX),
          }
        }
        const samples = trend.samples.filter((/** @type {any} */ entry) => entry !== null && typeof entry === 'object' && Number.isFinite(entry.at))
        const series = groupTrendByDay(samples, days)
        const recorded = series.filter((entry) => entry.samples > 0)
        const first = recorded[0]
        const last = recorded[recorded.length - 1]
        return {
          available: true,
          mode: 'trend',
          days,
          series,
          recordedDays: recorded.length,
          totalSamples: samples.length,
          deltaBytes: first === undefined || last === undefined ? 0 : last.lastBytes - first.avgBytes,
          firstDay: first === undefined ? null : first.day,
          lastDay: last === undefined ? null : last.day,
          budget: last === undefined ? null : last.budget,
          overBudgetDays: recorded.filter((entry) => entry.budget !== null && entry.maxBytes > entry.budget).length,
          minIntervalMs: TREND_MIN_INTERVAL_MS,
          retentionDays: TREND_RETENTION_DAYS,
          maxSamples: TREND_MAX_SAMPLES,
          note: '样本在每次生成「按文件」视图时记录（同一目录 10 分钟内只记一次，最多 500 条、保留 180 天）；只记录字节与预算，不记录指令内容。',
        }
      },
      /** Exact instruction blocks recorded in one session log. */
      'instruction.session': async (params) => {
        const p = paramsOf(params)
        return sessionValue(p)
      },
      /** Compare the files approximation with the session's last baseline block. */
      'instruction.compare': async (params) => {
        const p = paramsOf(params)
        const cwd = cwdOf(p)
        const [filesSide, sessionSide] = await Promise.all([previewValue(cwd), sessionValue(p)])
        if (filesSide.available !== true) {
          return {
            available: false,
            reason: textOrNull(filesSide.reason) ?? '文件侧预览不可用',
            hint: textOrNull(filesSide.hint) ?? '请确认 AGENTS.md 模块与指令预算可用',
          }
        }
        if (sessionSide.available !== true) {
          return {
            available: false,
            reason: textOrNull(sessionSide.reason) ?? '会话侧不可用',
            hint: textOrNull(sessionSide.hint) ?? '会话精确视图需要宿主 sessionQuery.readSession；可改用 instruction.preview 查看文件侧',
          }
        }
        const items = Array.isArray(sessionSide.items) ? sessionSide.items : []
        const baseline = latestBaselineItem(items)
        const filesBytes = finiteNumber(filesSide.bytes) ?? 0
        const sessionBytes = baseline === null ? 0 : /** @type {number} */ (baseline.bytes)
        const sameText = baseline !== null
          && baseline.truncated !== true
          && typeof filesSide.text === 'string'
          && filesSide.text === baseline.text
        /** @type {string[]} */
        const explanations = []
        if (!sameText) {
          if (sessionBytes < filesBytes) {
            explanations.push('会话侧更小：基线写入后指令文件变大，或当时触发了预算截断/精简提示。')
          } else if (sessionBytes > filesBytes) {
            explanations.push('会话侧更大：基线写入时指令文件比现在多，之后有文件被删除或缩短。')
          } else {
            explanations.push('字节数相同但内容不同：同一预算下的文件内容已变化。')
          }
          if (filesSide.exact !== true) {
            explanations.push('文件侧不是精确文本（存在省略或截断），差异可能由重组近似造成。')
          }
          if (baseline !== null && baseline.truncated === true) {
            explanations.push('会话侧基线块在本次响应里被截断，逐字节比较不可信。')
          }
          explanations.push('会话侧是写入当时的快照，文件侧是现在磁盘上的内容；两者不同通常说明指令在会话开始后被改过。')
        }
        return {
          available: true,
          mode: 'compare',
          filesBytes,
          sessionBytes,
          deltaBytes: sessionBytes - filesBytes,
          sameText,
          exactFiles: filesSide.exact === true,
          sessionItems: finiteNumber(sessionSide.count) ?? items.length,
          sessionSeq: baseline === null ? null : baseline.seq,
          sessionAt: baseline === null ? null : baseline.at,
          explanations,
          note: '对比只读：files 侧是按预算重组的近似文本（exactFiles 表示是否精确），session 侧取最后一条 baseline 指令块（无 baseline 时取最后一条指令事件）；sameText 为逐字节比较，任一侧文本被截断时为 false。',
        }
      },
    },
  }
}
