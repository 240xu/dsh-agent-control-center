/**
 * B · Tool management — a read-only inventory of the host tool registry plus
 * historical call aggregation folded from session events.
 *
 * Three status layers are reported separately and are never collapsed into
 * "available" (PROMPT-FINAL §4 B1-2):
 *   1. registered — the name resolves in some registry view;
 *   2. visible to an Agent — `tools.definitions(agent)` contains the name
 *      (global restrictions and the Agent scope chain applied);
 *   3. called — `tool/call` events exist in the scanned session window.
 *
 * Static checks only. This module never calls `definition.execute()`,
 * `tools.resolve()` (which evaluates `when` conditions), or any host mutator;
 * B1-3 forbids liveness probing. "Duration" comes from the `time` field of the
 * paired `tool/result` and `tool/call` envelope records and is reported only
 * when such a pair exists.
 *
 * Capability absence degrades a block to `{ available: false, reason }`; it is
 * never rendered as a fabricated zero (01-CONTRACT §5).
 *
 * @module dsh-agent-control-center/modules/tools
 */
import { createCache, resolveCacheTtlMs, scheduleWarmup, withCacheMeta } from '../core/cache.js'
import { isExecutable, readDefinitions, readSchemaProjection, toolsApiKind } from '../core/tools-view.js'

/** List descriptions are truncated; `tools.detail` carries the full text. */
const DESCRIPTION_LIMIT = 240
/** Full tool schemas are large (office tools reach tens of KiB). */
const SCHEMA_BYTE_LIMIT = 64 * 1024
const OUTPUT_SCHEMA_BYTE_LIMIT = 32 * 1024
const MAX_DURATIONS = 1000
const MAX_CLUSTER_KEYS = 500
const MAX_SKIPPED_SESSIONS = 10
const MAX_ITEM_AGENTS = 8
/**
 * Session-log reads in flight per history scan. Log decoding is synchronous on
 * the main thread, so wider batches compete for it instead of hiding I/O.
 */
const SESSION_READ_CONCURRENCY = 2

const DEFAULTS = Object.freeze({
  days: 7,
  maxSessions: 25,
  timeBudgetMs: 5000,
  limit: 300,
  clusters: 10,
  samples: 10,
})

const DAY_MS = 24 * 60 * 60 * 1000

/** Default lifetime for the inventory views; `config.cacheTtlMs` overrides it. */
const CACHE_TTL_MS = 30_000
/** One entry per parameter combination; bounded so a client cannot grow the map. */
const CACHE_MAX_ENTRIES = 24
/** Parameters warmed at activation, matching the first page load (days=7, presets on). */
const PREWARM_PARAMS = Object.freeze({ days: 7, includePresets: true })

export default function createModule(core) {
  const { util } = core
  // Inventory reads are the hottest Host path (registry views plus a bounded
  // event scan per page load). One shared cache carries all three methods; keys
  // include every parameter that changes the result, never the derived clock
  // value, so repeated loads of one page hit.
  const configuredTtlMs = resolveCacheTtlMs(core.config, 'tools', CACHE_TTL_MS)
  const inventoryCache = createCache({
    ttlMs: configuredTtlMs,
    maxEntries: CACHE_MAX_ENTRIES,
    label: 'tools:inventory',
  })

  /**
   * Resolve one inventory value through the cache. A degraded block
   * (`available:false`) is a transient capability failure, so it is not stored:
   * the next call retries instead of pinning the failure for the whole TTL.
   * @param {string} key
   * @param {boolean} refresh bypass the stored value but still join an in-flight scan
   * @param {() => Promise<Record<string, any>>} compute
   * @returns {Promise<Record<string, any>>}
   */
  async function cached(key, refresh, compute) {
    const resolved = await inventoryCache.resolve(key, compute, {
      force: refresh,
      shouldCache: (value) => value !== null && typeof value === 'object' && value.available === true,
    })
    return withCacheMeta(resolved)
  }

  /** Read a host service without assuming it exists (never throws). */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /** A block-level "not available" value carrying the reason the UI shows. */
  function unavailable(reason, hint) {
    return { available: false, reason: String(reason), ...(hint === undefined ? {} : { hint: String(hint) }) }
  }

  /** @param {unknown} value @returns {string} */
  function text(value) {
    return typeof value === 'string' ? value : ''
  }

  /** JSON round-trip probe used as a static serializability check. */
  function jsonProbe(value) {
    try {
      return { ok: true, value: JSON.parse(JSON.stringify(value)) }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }

  /** @param {unknown} value @param {number} max @returns {{ text: string, bytes: number, truncated: boolean }} */
  function boundedJson(value, max) {
    const probe = jsonProbe(value)
    if (!probe.ok) return { text: '', bytes: 0, truncated: false, error: probe.reason }
    const serialized = JSON.stringify(probe.value, null, 2)
    const bytes = Buffer.byteLength(serialized, 'utf8')
    if (bytes <= max) return { text: serialized, bytes, truncated: false }
    return { text: serialized.slice(0, max), bytes, truncated: true }
  }

  /** Extract model-visible text blocks only; unknown block types fall through. */
  function contentText(blocks) {
    if (!Array.isArray(blocks)) return ''
    const parts = []
    for (const block of blocks) {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
    return parts.join('\n').trim()
  }

  // -------------------------------------------------------------------------
  // Registry views
  // -------------------------------------------------------------------------

  /**
   * Static definition checks. Nothing here calls the tool: `execute` presence is
   * inspected via `typeof`, never invoked (B1-3).
   * @param {Record<string, any>} definition
   */
  function inspectDefinition(definition) {
    const issues = []
    const name = text(definition?.name)
    const description = text(definition?.description)
    const parameters = definition?.parameters
    let schemaParsable = true
    let parameterCount = 0
    if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
      schemaParsable = false
      issues.push({ code: 'parameters_missing', message: 'parameters 不是 JSON Schema 对象' })
    } else {
      if (parameters.type !== undefined && parameters.type !== 'object') {
        schemaParsable = false
        issues.push({ code: 'parameters_type_invalid', message: `parameters.type=${JSON.stringify(parameters.type)}（应为 object）` })
      }
      const properties = parameters.properties
      if (properties !== undefined) {
        if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
          schemaParsable = false
          issues.push({ code: 'properties_invalid', message: 'parameters.properties 不是对象' })
        } else {
          parameterCount = Object.keys(properties).length
        }
      }
      const probe = jsonProbe(parameters)
      if (!probe.ok) {
        schemaParsable = false
        issues.push({ code: 'parameters_not_serializable', message: `parameters 无法 JSON 序列化：${probe.reason}` })
      }
    }
    const hasExecute = typeof definition?.execute === 'function'
    if (!hasExecute) issues.push({ code: 'execute_missing', message: '定义缺少 execute 函数' })
    const output = definition?.output
    const hasOutput = output !== null && typeof output === 'object' && !Array.isArray(output)
    if (!hasOutput) {
      issues.push({ code: 'output_missing', message: '定义缺少 output 声明' })
    } else {
      if (output.schema === null || typeof output.schema !== 'object') issues.push({ code: 'output_schema_missing', message: 'output.schema 缺失' })
      if (typeof output.render !== 'function') issues.push({ code: 'output_render_missing', message: 'output.render 缺失' })
    }
    if (description.length === 0) issues.push({ code: 'description_missing', message: 'description 为空' })
    const complete = !issues.some((issue) => issue.code !== 'description_missing')
    const timeoutMs = typeof definition?.timeoutMs === 'number' && Number.isFinite(definition.timeoutMs) ? definition.timeoutMs : null
    return {
      name,
      description,
      descriptionLength: description.length,
      parameterCount,
      deferLoading: definition?.deferLoading === true,
      timeoutMs,
      hasExecute,
      hasOutput,
      schemaParsable,
      definitionComplete: complete,
      issues,
    }
  }

  /**
   * Read one registry view through `tools.definitions(scope)`. Global view is
   * `definitions()` (no scope); an Agent view is `definitions(agent)` where the
   * Agent object itself is the scope key (dsh-tools/src/index.ts:305 plus
   * dsh-agent-loop/src/agent.ts:148 `createScope(loopCtx, this)`).
   * @param {any} tools
   * @param {unknown} scope
   */
  function readView(tools, scope) {
    return readDefinitions(tools, scope)
  }

  /** @param {string} name @param {{ inGlobal: boolean, scopes: string[] }} checks */
  function classifySource(name, checks) {
    if (name.startsWith('mcp__')) {
      const parts = name.split('__')
      return {
        kind: 'mcp',
        server: parts.length >= 3 ? parts[1] : null,
        basis: '名称前缀 mcp__<server>__（dsh-mcp-client 公开命名约定，tools.ts:92）',
      }
    }
    if (checks.inGlobal) {
      return { kind: 'global', basis: 'tools.definitions() 全局视图可见；宿主未公开注册来源，无法区分内置与插件' }
    }
    if (checks.scopes.length > 0) {
      return { kind: 'scoped', basis: '仅在 Agent/预设作用域视图中可见（作用域注册，来源插件不可判定）' }
    }
    return { kind: 'unknown', basis: '仅见于历史调用事件，当前注册表没有任何视图包含该名称' }
  }

  /**
   * Snapshot every registry view the host lets us read. Preset views cost a
   * scope lease per preset, so callers opt in.
   * @param {{ includePresets?: boolean, maxPresets?: number }} [options]
   */
  async function registrySnapshot(options = {}) {
    const tools = service('tools')
    if (tools === undefined || toolsApiKind(tools) === null) {
      return unavailable('宿主未提供 tools 服务（或缺少 getAll/definitions 方法）', '工具清单只能来自宿主工具注册表；本模块不做磁盘推断')
    }
    const globalView = readView(tools, undefined)
    const globalByName = new Map()
    for (const definition of globalView.definitions) {
      if (definition !== null && typeof definition === 'object' && typeof definition.name === 'string') {
        globalByName.set(definition.name, definition)
      }
    }

    const schemaProjection = readSchemaProjection(tools)

    const agentsService = service('agents')
    let liveAgents = []
    let agentsError = null
    if (agentsService !== undefined && typeof agentsService.list === 'function') {
      try {
        const listed = await Promise.resolve(agentsService.list())
        if (Array.isArray(listed)) liveAgents = listed.filter((agent) => agent !== null && typeof agent === 'object')
        else agentsError = 'agents.list() 未返回数组'
      } catch (error) {
        agentsError = util.redact(String(error?.message ?? error), 200)
      }
    } else {
      agentsError = '宿主未提供 agents 服务（或缺少 list 方法）'
    }

    const agentViews = []
    for (const agent of liveAgents) {
      const id = String(agent.id)
      const status = typeof agent.status === 'string' ? agent.status : null
      try {
        const view = readView(tools, agent)
        const byName = new Map()
        for (const definition of view.definitions) {
          if (definition !== null && typeof definition === 'object' && typeof definition.name === 'string') {
            byName.set(definition.name, definition)
          }
        }
        agentViews.push({ id, status, available: true, names: byName, agent })
      } catch (error) {
        agentViews.push({ id, status, available: false, names: new Map(), agent, reason: util.redact(String(error?.message ?? error), 200) })
      }
    }

    const presetViews = []
    let presetsError = null
    if (options.includePresets === true) {
      const presetsService = service('agentPresets')
      if (presetsService !== undefined && typeof presetsService.list === 'function') {
        let presets = []
        try {
          const listed = await Promise.resolve(presetsService.list())
          if (Array.isArray(listed)) presets = listed
          else presetsError = 'agentPresets.list() 未返回数组'
        } catch (error) {
          presetsError = util.redact(String(error?.message ?? error), 200)
        }
        const cap = typeof options.maxPresets === 'number' ? options.maxPresets : 20
        for (const preset of presets.slice(0, cap)) {
          const id = String(preset?.id ?? '')
          if (id.length === 0) continue
          const names = new Map()
          let available = false
          let reason
          if (typeof presetsService.acquireScope !== 'function') {
            reason = '宿主 agentPresets 服务缺少 acquireScope()，无法读取预设作用域'
          } else {
            let lease
            try {
              lease = await presetsService.acquireScope(id)
              const view = readView(tools, lease.key)
              for (const definition of view.definitions) {
                if (definition !== null && typeof definition === 'object' && typeof definition.name === 'string') {
                  names.set(definition.name, definition)
                }
              }
              available = true
            } catch (error) {
              reason = util.redact(String(error?.message ?? error), 200)
            } finally {
              if (lease !== undefined && typeof lease[Symbol.asyncDispose] === 'function') {
                try {
                  await lease[Symbol.asyncDispose]()
                } catch {
                  // Disposing a read lease must never fail the inventory read.
                }
              }
            }
          }
          presetViews.push({ id, available, names, reason })
        }
        if (presets.length > cap) presetsError = `预设视图仅读取前 ${cap} 个（共 ${presets.length} 个）`
      } else {
        presetsError = '宿主未提供 agentPresets 服务（或缺少 list 方法）'
      }
    }

    return {
      available: true,
      tools,
      globalByName,
      globalCount: globalByName.size,
      schemaProjection,
      agentViews,
      liveAgents,
      agentsError,
      presetViews,
      presetsError,
    }
  }

  /**
   * Resolve which live Agent is "current". The HTTP channel carries no session
   * identity, so an explicit `agentId` is required whenever more than one Agent
   * is live; guessing would attribute visibility to the wrong Agent.
   * @param {Array<{ id: string, agent: any }>} agentViews
   * @param {string | undefined} wantedId
   */
  function resolveCurrentAgent(agentViews, wantedId) {
    if (typeof wantedId === 'string' && wantedId.length > 0) {
      const found = agentViews.find((view) => view.id === wantedId)
      if (found === undefined) return unavailable(`未找到活跃 Agent：${wantedId}`, '可能是会话已结束；刷新后重试或选择其它 Agent')
      return { available: true, id: found.id, basis: '参数 agentId 指定' }
    }
    if (agentViews.length === 0) return unavailable('当前没有活跃 Agent', '打开一个会话后再查看"对当前 Agent 可见"')
    if (agentViews.length === 1) return { available: true, id: agentViews[0].id, basis: '唯一活跃 Agent' }
    return unavailable(`当前有 ${agentViews.length} 个活跃 Agent，无法唯一确定`, '请通过 agentId 参数指定要判断的 Agent')
  }

  // -------------------------------------------------------------------------
  // Historical call aggregation
  // -------------------------------------------------------------------------

  /** @param {Record<string, any>} data */
  function failureCluster(data) {
    const error = data?.error
    if (error !== null && typeof error === 'object') {
      const code = text(error.code).length > 0 ? text(error.code) : text(error.name)
      if (code.length > 0) return { kind: 'code', key: `code:${code.slice(0, 80)}` }
      const reason = text(error.reason).trim()
      if (reason.length > 0) return { kind: 'message', key: `message:${util.redact(reason, 80)}` }
    }
    const messageText = contentText(data?.message?.content)
    if (messageText.length > 0) return { kind: 'message', key: `message:${util.redact(messageText, 80)}` }
    return { kind: 'unknown', key: 'unknown:no-error-identity' }
  }

  /** @param {Record<string, any>} data @returns {string} */
  function failureSummary(data) {
    const error = data?.error
    if (error !== null && typeof error === 'object') {
      const reason = text(error.reason).trim()
      if (reason.length > 0) return util.redact(reason, 160)
      const code = text(error.code).length > 0 ? text(error.code) : text(error.name)
      if (code.length > 0) return util.redact(`错误码 ${code}`, 160)
    }
    const messageText = contentText(data?.message?.content)
    if (messageText.length > 0) return util.redact(messageText, 160)
    return '事件不含错误描述'
  }

  /** Keep a bounded, newest-first list without retaining every failure. */
  function pushSample(list, sample, limit) {
    if (list.length >= limit && sample.at <= list[list.length - 1].at) return
    list.push(sample)
    list.sort((left, right) => right.at - left.at)
    if (list.length > limit) list.length = limit
  }

  /** @param {number[]} values */
  function durationSummary(values) {
    if (values.length === 0) {
      return unavailable('没有可配对的时间戳（tool/call.time 与 tool/result.time）', '耗时不使用调用次数推算')
    }
    const sorted = [...values].sort((left, right) => left - right)
    const sum = sorted.reduce((total, value) => total + value, 0)
    const middle = Math.floor(sorted.length / 2)
    const median = sorted.length % 2 === 0 ? Math.round((sorted[middle - 1] + sorted[middle]) / 2) : sorted[middle]
    return {
      available: true,
      samples: sorted.length,
      minMs: sorted[0],
      maxMs: sorted[sorted.length - 1],
      avgMs: Math.round(sum / sorted.length),
      medianMs: median,
      basis: 'tool/result.time − tool/call.time（事件信封时间差，含排队与调度开销，不是工具内部执行耗时）',
    }
  }

  /**
   * Fold results keyed by the scan bounds. The page issues summary + list +
   * detail in sequence; without this memo each one re-reads the same sessions.
   */
  const historyMemo = new Map()
  /**
   * Verdict on the host's observation options. A rejecting `observeSession()`
   * (an older surface that does not know the option) disables that read path
   * for the module lifetime so later scans do not re-probe it.
   */
  let observationsUsable = true

  /** @param {{ from: number, to: number, maxSessions: number, timeBudgetMs: number, sampleLimit: number, refresh?: boolean }} options */
  async function sharedHistory(options) {
    const key = `${options.from}|${options.to}|${options.maxSessions}|${options.timeBudgetMs}|${options.sampleLimit}`
    const ttl = typeof core.config?.cacheTtlMs === 'number' ? core.config.cacheTtlMs : 60 * 1000
    const entry = historyMemo.get(key)
    const now = Date.now()
    if (options.refresh !== true && entry !== undefined && now - entry.at < ttl) {
      return withCacheMeta({ value: entry.value, cached: true, ageMs: now - entry.at })
    }
    const value = await aggregateHistory(options)
    // A degraded block is worth keeping too: the next request avoids the
    // failure path without pretending it succeeded.
    historyMemo.set(key, { at: Date.now(), value })
    if (historyMemo.size > 24) {
      const oldest = [...historyMemo.entries()].sort((left, right) => left[1].at - right[1].at)[0]
      if (oldest !== undefined) historyMemo.delete(oldest[0])
    }
    return withCacheMeta({ value, cached: false, ageMs: 0 })
  }

  /**
   * Read one session's complete event log through the cheapest host API.
   *
   * `sessionQuery.observeSession()` (public since 0.2.3) serves the same log as
   * `readSession()` while skipping the per-call corpus listing, the two full
   * deep clones, and the separate replay validation that `readSession()`
   * performs. Observed event objects are read-only, which is all this fold
   * needs. A host whose observation call rejects with `TypeError` (unknown
   * options on an older surface) is retried through `readSession()` and not
   * probed again for the rest of the scan.
   *
   * @param {any} query host sessionQuery service (listSessions already checked)
   * @returns {null | ((sessionId: unknown) => Promise<any[]>)} null when the host exposes no session read
   */
  function sessionEventReader(query) {
    if (typeof query.observeSession !== 'function') return null
    return async (sessionId) => {
      if (observationsUsable) {
        try {
          const lease = await query.observeSession(sessionId, { projectionMode: 'none' })
          try {
            return Array.isArray(lease?.events) ? lease.events : []
          } finally {
            try {
              lease?.[Symbol.dispose]?.()
            } catch {
              // Releasing a read lease must never fail the scan.
            }
          }
        } catch (error) {
          // Without a legacy read there is no fallback to retry through.
          if (!(error instanceof TypeError) || typeof query.readSession !== 'function') throw error
          observationsUsable = false
        }
      }
      const snapshot = await Promise.resolve(query.readSession(sessionId))
      return Array.isArray(snapshot?.events) ? snapshot.events : []
    }
  }

  /**
   * Fold `tool/call` / `tool/result` pairs over the newest sessions inside the
   * time window. `listEvents()` carries no payload (session-query traps §1.7),
   * so full logs come from {@link sessionEventReader}; the scan is bounded by
   * `maxSessions` and a soft deadline and reports every truncation.
   * @param {{ from: number, to: number, maxSessions: number, timeBudgetMs: number, sampleLimit: number }} options
   */
  async function aggregateHistory(options) {
    const query = service('sessionQuery')
    const readEvents = query === undefined || typeof query.listSessions !== 'function'
      ? null
      : sessionEventReader(query) ?? (typeof query.readSession === 'function'
        ? async (sessionId) => {
          const snapshot = await Promise.resolve(query.readSession(sessionId))
          return Array.isArray(snapshot?.events) ? snapshot.events : []
        }
        : null)
    if (readEvents === null) {
      return unavailable('宿主未提供 sessionQuery（需要 listSessions 与 readSession/observeSession）', '历史调用统计来自会话事件，不执行任何工具')
    }
    let records = []
    try {
      const listed = await Promise.resolve(query.listSessions())
      if (Array.isArray(listed)) records = listed
    } catch (error) {
      return unavailable('读取会话列表失败', util.redact(String(error?.message ?? error), 200))
    }

    const byTool = new Map()
    const clusterTotals = new Map()
    const samples = []
    const skipped = []
    const deadline = Date.now() + options.timeBudgetMs
    let scanned = 0
    let sessionsWithEvents = 0
    let truncated = false
    let truncationReason = null
    const totals = { calls: 0, results: 0, successes: 0, failures: 0, unpaired: 0, orphanResults: 0, resultsWithoutState: 0 }
    let failuresWithIdentity = 0

    const toolEntry = (name) => {
      let entry = byTool.get(name)
      if (entry === undefined) {
        entry = {
          name,
          calls: 0,
          results: 0,
          successes: 0,
          failures: 0,
          unpaired: 0,
          firstCallAt: null,
          lastCallAt: null,
          lastFailureAt: null,
          durations: [],
          clusters: new Map(),
          hasDurations: false,
        }
        byTool.set(name, entry)
      }
      return entry
    }

    /** Record one session the scan could not read, newest bounded sample only. */
    const pushSkipped = (id, reason) => {
      if (skipped.length < MAX_SKIPPED_SESSIONS) skipped.push({ id: String(id), reason })
    }

    /**
     * Fold one session's complete event log into the accumulators. Sessions are
     * folded in list order, so a batched read produces the same numbers as a
     * strictly sequential one.
     * @param {any[]} events
     */
    const scanSession = (events) => {
      const openCalls = new Map()
      let sessionHadToolEvent = false
      for (const event of events) {
        if (event === null || typeof event !== 'object') continue
        const time = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : null
        if (event.type === 'tool/call') {
          sessionHadToolEvent = true
          const data = event.data ?? {}
          const callId = data.callId === undefined || data.callId === null ? '' : String(data.callId)
          openCalls.set(callId, {
            name: text(data.name).length > 0 ? data.name : '(unknown)',
            time,
          })
          continue
        }
        if (event.type !== 'tool/result') continue
        sessionHadToolEvent = true
        const data = event.data ?? {}
        totals.results += 1
        const callId = data?.message?.toolCallId === undefined ? '' : String(data.message.toolCallId)
        const call = openCalls.get(callId)
        if (call !== undefined) openCalls.delete(callId)
        const hasState = data?.message !== null && typeof data?.message === 'object'
        if (!hasState) totals.resultsWithoutState += 1
        const isFailure = hasState ? data.message.isError === true : false
        const failure = isFailure ? failureCluster(data) : null
        if (isFailure && data?.error !== null && typeof data?.error === 'object') failuresWithIdentity += 1
        if (call === undefined) {
          totals.orphanResults += 1
          continue
        }
        const inWindow = call.time !== null && call.time >= options.from && call.time <= options.to
        if (!inWindow) continue
        const entry = toolEntry(call.name)
        entry.calls += 1
        entry.firstCallAt = entry.firstCallAt === null ? call.time : Math.min(entry.firstCallAt, call.time)
        entry.lastCallAt = entry.lastCallAt === null ? call.time : Math.max(entry.lastCallAt, call.time)
        if (time !== null && call.time !== null && time >= call.time) {
          entry.hasDurations = true
          if (entry.durations.length < MAX_DURATIONS) entry.durations.push(time - call.time)
        }
        if (!hasState) {
          totals.unpaired += 1
          continue
        }
        totals.calls += 1
        entry.results += 1
        if (isFailure) {
          totals.failures += 1
          entry.failures += 1
          entry.lastFailureAt = time === null ? entry.lastFailureAt : entry.lastFailureAt === null ? time : Math.max(entry.lastFailureAt, time)
          const clusterKey = failure.key
          let cluster = entry.clusters.get(clusterKey)
          if (cluster === undefined && entry.clusters.size < MAX_CLUSTER_KEYS) {
            cluster = { key: clusterKey, kind: failure.kind, count: 0, firstAt: time, lastAt: time, example: failureSummary(data) }
            entry.clusters.set(clusterKey, cluster)
          }
          if (cluster !== undefined) {
            cluster.count += 1
            cluster.lastAt = time === null ? cluster.lastAt : cluster.lastAt === null ? time : Math.max(cluster.lastAt, time)
          }
          const globalCluster = clusterTotals.get(clusterKey)
          if (globalCluster === undefined) {
            clusterTotals.set(clusterKey, { key: clusterKey, kind: failure.kind, count: 1, lastAt: time })
          } else {
            globalCluster.count += 1
            globalCluster.lastAt = time === null ? globalCluster.lastAt : Math.max(globalCluster.lastAt ?? 0, time)
          }
          pushSample(samples, {
            tool: call.name,
            at: time,
            cluster: clusterKey,
            kind: failure.kind,
            summary: failureSummary(data),
          }, options.sampleLimit)
        } else {
          totals.successes += 1
          entry.successes += 1
        }
      }
      if (sessionHadToolEvent) sessionsWithEvents += 1
      // Calls without any result event are "unknown outcome", never failures.
      for (const [callId, call] of openCalls) {
        if (call.time !== null && call.time >= options.from && call.time <= options.to) {
          const entry = toolEntry(call.name)
          entry.calls += 1
          entry.unpaired += 1
          entry.firstCallAt = entry.firstCallAt === null ? call.time : Math.min(entry.firstCallAt, call.time)
          entry.lastCallAt = entry.lastCallAt === null ? call.time : Math.max(entry.lastCallAt, call.time)
          totals.unpaired += 1
        }
        openCalls.delete(callId)
      }
    }

    // Reads overlap so file I/O of one session hides behind the synchronous
    // Zstandard decode of the other; wider batches only contend for that decode.
    let cursor = 0
    while (cursor < records.length) {
      if (scanned >= options.maxSessions) {
        truncated = true
        truncationReason = `仅扫描最近 ${options.maxSessions} 个会话（共 ${records.length} 个）`
        break
      }
      if (Date.now() > deadline) {
        truncated = true
        truncationReason = `扫描达到时间预算 ${options.timeBudgetMs} ms，剩余会话未读取`
        break
      }
      const batchSize = Math.min(SESSION_READ_CONCURRENCY, options.maxSessions - scanned)
      const batch = []
      while (cursor < records.length && batch.length < batchSize) {
        const record = records[cursor]
        cursor += 1
        const id = record?.header?.id
        if (id === undefined || id === null) continue
        if (record?.formatStatus === 'migration-required') {
          pushSkipped(id, '会话格式待迁移，未读取')
          continue
        }
        batch.push({ id })
      }
      if (batch.length === 0) continue
      // A single huge live session can keep readSession() busy far beyond the
      // history budget; race each batch read with the remaining deadline so the
      // overall cache factory timeout is never hit.
      const remainingMs = Math.max(250, deadline - Date.now() + 500)
      const withTimeout = (promise, limitMs) => {
        let timer
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('读取超时（超出时间预算）'), { code: 'timeout' })), limitMs)
        })
        return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
      }
      const outcomes = await Promise.allSettled(batch.map((entry) => withTimeout(Promise.resolve(readEvents(entry.id)), remainingMs)))
      for (let index = 0; index < outcomes.length; index += 1) {
        const outcome = outcomes[index]
        if (outcome.status === 'rejected') {
          if (outcome.reason?.code === 'timeout') {
            truncated = true
            truncationReason = `读取部分会话超时（时间预算 ${options.timeBudgetMs} ms），结果可能不完整`
          }
          pushSkipped(batch[index].id, util.redact(String(outcome.reason?.message ?? outcome.reason), 160))
          continue
        }
        scanned += 1
        scanSession(outcome.value)
      }
      if (Date.now() > deadline) {
        truncated = true
        if (truncationReason === null) truncationReason = `扫描达到时间预算 ${options.timeBudgetMs} ms，剩余会话未读取`
        break
      }
    }

    const errorState = totals.results === 0
      ? unavailable('没有 tool/result 事件，事件不含错误状态')
      : totals.resultsWithoutState === totals.results
        ? unavailable('事件不含错误状态字段（tool/result.data.message.isError 缺失）')
        : {
          available: true,
          eventsWithoutState: totals.resultsWithoutState,
          failureEventsWithIdentity: failuresWithIdentity,
          basis: 'tool/result.data.message.isError（成败）+ tool/result.data.error（失败身份，可选）',
        }

    const empty = totals.calls === 0 && totals.results === 0 && totals.unpaired === 0 && totals.orphanResults === 0
    return {
      available: true,
      window: { from: options.from, to: options.to },
      empty,
      scannedSessions: scanned,
      sessionsWithEvents,
      skippedSessions: skipped,
      skippedCount: records.length - scanned,
      truncated,
      truncationReason,
      totals,
      errorState,
      failuresWithoutIdentity: totals.failures - failuresWithIdentity,
      byTool,
      clusterTotals,
      samples,
    }
  }

  /** @param {any} history */
  function historyEnvelope(history) {
    if (history.available !== true) return unavailable(history.reason, history.hint)
    return {
      available: true,
      empty: history.empty === true,
      scannedSessions: history.scannedSessions,
      sessionsWithEvents: history.sessionsWithEvents,
      skippedCount: history.skippedCount,
      skippedSessions: history.skippedSessions,
      truncated: history.truncated,
      truncationReason: history.truncationReason,
      window: history.window,
      totals: history.totals,
      errorState: history.errorState,
      failuresWithoutIdentity: history.failuresWithoutIdentity,
      // Freshness of the shared history fold (the way to force a re-read is
      // `refresh: true` on the request).
      cached: history.cached === true,
      cacheAgeMs: typeof history.cacheAgeMs === 'number' ? history.cacheAgeMs : 0,
    }
  }

  /** @param {any} history @param {string} name */
  function toolHistory(history, name) {
    if (history.available !== true) return unavailable(history.reason, history.hint)
    const entry = history.byTool.get(name)
    if (entry === undefined) {
      return unavailable('该工具在扫描窗口内没有任何调用记录', '不显示 0% 成功率或 0ms；扩大时间范围或会话数后再看')
    }
    const paired = entry.successes + entry.failures
    return {
      available: true,
      calls: entry.calls,
      successes: entry.successes,
      failures: entry.failures,
      unpaired: entry.unpaired,
      lastCallAt: entry.lastCallAt,
      lastFailureAt: entry.lastFailureAt,
      successRate: paired === 0
        ? unavailable('没有配对结果事件，成功率不可用', '不把未知结果当作成功或失败')
        : { available: true, value: entry.successes / paired, paired, basis: '已配对 tool/result 中 message.isError !== true 的比例' },
    }
  }

  // -------------------------------------------------------------------------
  // Item assembly
  // -------------------------------------------------------------------------

  /**
   * @param {string} name
   * @param {any} registry
   * @param {{ history: any, current: any, includePresets: boolean }} context
   */
  function buildItem(name, registry, context) {
    const globalDefinition = registry.globalByName.get(name)
    const inspected = globalDefinition === undefined ? null : inspectDefinition(globalDefinition)
    const agentRows = registry.agentViews.map((view) => {
      if (!view.available) return { id: view.id, available: false, visible: null, reason: view.reason }
      const visible = view.names.has(name)
      if (!visible) return { id: view.id, available: true, visible: false, conditional: null }
      let conditional = null
      const executable = isExecutable(registry.tools, name, view.agent)
      if (executable !== null) conditional = executable === false
      const shadowed = globalDefinition !== undefined && view.names.get(name) !== globalDefinition
      return { id: view.id, available: true, visible: true, conditional, shadowed }
    })
    const presetRows = context.includePresets
      ? registry.presetViews.map((view) => ({ id: view.id, available: view.available, visible: view.available ? view.names.has(name) : null, ...(view.available ? {} : { reason: view.reason }) }))
      : []
    const registered = globalDefinition !== undefined || agentRows.some((row) => row.visible === true) || presetRows.some((row) => row.visible === true)
    // Report where a name is actually registered, not every scope that can see
    // a global definition: a global tool appears in every Agent view, which
    // would make "registered in" meaningless.
    const registeredWhere = []
    if (globalDefinition !== undefined) registeredWhere.push('global')
    for (const row of agentRows) {
      if (row.visible !== true) continue
      if (globalDefinition === undefined || row.shadowed === true) registeredWhere.push(`agent:${row.id}`)
    }
    for (const row of presetRows) {
      if (row.visible === true && globalDefinition === undefined) registeredWhere.push(`preset:${row.id}`)
    }

    const currentRow = context.current.available === true ? agentRows.find((row) => row.id === context.current.id) : undefined
    const visibleToCurrentAgent = context.current.available !== true || currentRow === undefined ? null : currentRow.visible === true

    let called
    if (context.history.available !== true) called = 'unavailable'
    else called = (context.history.byTool.get(name)?.calls ?? 0) > 0 ? 'yes' : 'no'

    const scopes = []
    for (const row of agentRows) if (row.visible === true) scopes.push(`agent:${row.id}`)
    for (const row of presetRows) if (row.visible === true) scopes.push(`preset:${row.id}`)

    return {
      name,
      description: globalDefinition === undefined ? '' : util.redact(text(globalDefinition.description), DESCRIPTION_LIMIT),
      descriptionLength: inspected === null ? 0 : inspected.descriptionLength,
      source: classifySource(name, { inGlobal: globalDefinition !== undefined, scopes }),
      registered,
      registeredWhere,
      status: {
        registered: registered ? 'yes' : 'no',
        visibleToCurrentAgent: visibleToCurrentAgent === null ? 'unknown' : visibleToCurrentAgent ? 'yes' : 'no',
        called,
      },
      visibility: {
        available: context.current.available === true,
        ...(context.current.available === true ? { currentAgent: context.current.id, basis: context.current.basis } : { reason: context.current.reason, hint: context.current.hint }),
        agents: agentRows.slice(0, MAX_ITEM_AGENTS),
        agentCount: agentRows.length,
        presets: presetRows.slice(0, MAX_ITEM_AGENTS),
        presetCount: presetRows.length,
      },
      checks: inspected === null
        ? { schemaParsable: null, definitionComplete: null, executablePresent: null, nameUnique: null, issues: [], shadowedIn: [] }
        : {
          schemaParsable: inspected.schemaParsable,
          definitionComplete: inspected.definitionComplete,
          executablePresent: inspected.hasExecute,
          nameUnique: true,
          issues: inspected.issues,
          shadowedIn: agentRows.filter((row) => row.shadowed === true).map((row) => row.id),
        },
      schema: inspected === null
        ? unavailable('当前注册表中没有该名称，无法读取 schema')
        : {
          available: true,
          parameterCount: inspected.parameterCount,
          hasOutput: inspected.hasOutput,
          hasExecute: inspected.hasExecute,
          issues: inspected.issues,
          projection: registry.schemaProjection,
        },
      history: toolHistory(context.history, name),
    }
  }

  /** @param {Record<string, unknown>} params */
  function readWindow(params) {
    const days = util.numParam(params, 'days', { min: 1, max: 365, fallback: DEFAULTS.days })
    const now = Date.now()
    let from = now - days * DAY_MS
    let to = now
    const since = params.since
    if (since !== undefined && since !== null) {
      if (typeof since !== 'string') throw core.errors.badRequest('参数 since 必须是 ISO 时间字符串')
      const parsed = Date.parse(since)
      if (!Number.isFinite(parsed)) throw core.errors.badRequest('参数 since 不是合法时间')
      from = parsed
    }
    const until = params.until
    if (until !== undefined && until !== null) {
      if (typeof until !== 'string') throw core.errors.badRequest('参数 until 必须是 ISO 时间字符串')
      const parsed = Date.parse(until)
      if (!Number.isFinite(parsed)) throw core.errors.badRequest('参数 until 不是合法时间')
      to = parsed
    }
    if (from > to) throw core.errors.badRequest('时间窗口为空：since 晚于 until')
    // `sinceMs`/`untilMs` are the caller-supplied bounds only: a default window
    // derived from `days` must not leak the wall clock into a cache key.
    return {
      from,
      to,
      days,
      sinceMs: since === undefined || since === null ? null : from,
      untilMs: until === undefined || until === null ? null : to,
    }
  }

  /** @param {Record<string, unknown>} params */
  function historyParams(params) {
    return {
      maxSessions: util.numParam(params, 'maxSessions', { min: 1, max: 200, fallback: DEFAULTS.maxSessions }),
      timeBudgetMs: util.numParam(params, 'timeBudgetMs', { min: 100, max: 20000, fallback: DEFAULTS.timeBudgetMs }),
      // The host cache serves repeat reads; an explicit refresh re-reads sessions.
      refresh: util.boolParam(params, 'refresh', false),
    }
  }

  // -------------------------------------------------------------------------
  // Module
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // Methods and cache wiring
  // -------------------------------------------------------------------------

  /**
   * Uncached implementations. Parameter validation stays here, so a rejected
   * request throws before the cache lookup and can never store a value.
   */
  const implementations = {
    /** Read-only inventory: registry views, three status layers, call counts. */
    'tools.list': async (params) => {
      const window = readWindow(params)
        const limit = util.numParam(params, 'limit', { min: 1, max: 500, fallback: DEFAULTS.limit })
        const includeHistory = util.boolParam(params, 'includeHistory', true)
        const includePresets = util.boolParam(params, 'includePresets', false)
        const agentId = params.agentId === undefined || params.agentId === null ? undefined : util.strParam(params, 'agentId', { max: 200 })
        const historyOptions = historyParams(params)

        const registry = await registrySnapshot({ includePresets, maxPresets: 20 })
        if (registry.available !== true) {
          return {
            available: false,
            reason: registry.reason,
            hint: registry.hint,
            generatedAt: new Date().toISOString(),
          }
        }
        const current = resolveCurrentAgent(registry.agentViews, agentId)
        const history = includeHistory
          ? await sharedHistory({
            from: window.from,
            to: window.to,
            maxSessions: historyOptions.maxSessions,
            timeBudgetMs: historyOptions.timeBudgetMs,
            sampleLimit: 5,
            refresh: historyOptions.refresh,
          })
          : unavailable('按参数关闭了历史调用统计（includeHistory=false）')

        const names = new Set(registry.globalByName.keys())
        for (const view of registry.agentViews) for (const name of view.names.keys()) names.add(name)
        for (const view of registry.presetViews) for (const name of view.names.keys()) names.add(name)
        if (history.available === true) for (const name of history.byTool.keys()) names.add(name)

        const ordered = [...names].sort((left, right) => left.localeCompare(right))
        const listed = util.capList(ordered, limit)
        const items = listed.items.map((name) => buildItem(name, registry, { history, current, includePresets }))

        const notes = []
        if (registry.schemaProjection.available === false) notes.push(`宿主 schema 投影不可用：${registry.schemaProjection.reason}`)
        if (registry.agentsError !== null) notes.push(registry.agentsError)
        if (registry.presetsError !== null) notes.push(registry.presetsError)
        if (history.available === true && history.failuresWithoutIdentity > 0) {
          notes.push(`${history.failuresWithoutIdentity} 条失败事件不含 data.error 身份字段，错误按消息前 80 字符聚类`)
        }
        notes.push('未做执行探活：本页只读注册表与历史事件，不调用任何工具的 execute()')

        return {
          available: true,
          generatedAt: new Date().toISOString(),
          window: { from: new Date(window.from).toISOString(), to: new Date(window.to).toISOString(), days: window.days },
          registry: {
            available: true,
            globalCount: registry.globalCount,
            schemaProjection: registry.schemaProjection,
            liveAgents: registry.agentViews.map((view) => ({ id: view.id, status: view.status, available: view.available, toolCount: view.names.size, ...(view.available ? {} : { reason: view.reason }) })),
            presetViews: registry.presetViews.map((view) => ({ id: view.id, available: view.available, toolCount: view.names.size, ...(view.available ? {} : { reason: view.reason }) })),
            agentsError: registry.agentsError,
          },
          currentAgent: current,
          history: historyEnvelope(history),
          items,
          truncated: listed.truncated,
          total: listed.total,
          notes,
        }
      },

      /** One tool: full schema, visibility basis, statistics, error distribution. */
      'tools.detail': async (params) => {
        const name = util.strParam(params, 'name', { max: 200 })
        const window = readWindow(params)
        const includePresets = util.boolParam(params, 'includePresets', true)
        const agentId = params.agentId === undefined || params.agentId === null ? undefined : util.strParam(params, 'agentId', { max: 200 })
        const clusterLimit = util.numParam(params, 'clusters', { min: 1, max: 50, fallback: DEFAULTS.clusters })
        const sampleLimit = util.numParam(params, 'samples', { min: 1, max: 50, fallback: DEFAULTS.samples })
        const historyOptions = historyParams(params)

        const registry = await registrySnapshot({ includePresets, maxPresets: 20 })
        if (registry.available !== true) {
          return { available: false, reason: registry.reason, hint: registry.hint, name }
        }
        const current = resolveCurrentAgent(registry.agentViews, agentId)
        const history = await sharedHistory({
          from: window.from,
          to: window.to,
          maxSessions: historyOptions.maxSessions,
          timeBudgetMs: historyOptions.timeBudgetMs,
          sampleLimit,
          refresh: historyOptions.refresh,
        })
        const known = registry.globalByName.has(name)
          || registry.agentViews.some((view) => view.available && view.names.has(name))
          || registry.presetViews.some((view) => view.available && view.names.has(name))
          || (history.available === true && history.byTool.has(name))
        if (!known) throw core.errors.notFound(`工具不存在：${name}`, { hint: '注册表与历史事件中都没有该名称' })

        const globalDefinition = registry.globalByName.get(name)
        const scopedDefinition = globalDefinition === undefined
          ? [...registry.agentViews, ...registry.presetViews]
            .filter((view) => view.available === true && view.names instanceof Map)
            .map((view) => view.names.get(name))
            .find((candidate) => candidate !== undefined && candidate !== null)
          : undefined
        const definition = globalDefinition === undefined ? scopedDefinition : globalDefinition
        const schemaSource = globalDefinition !== undefined ? 'global' : definition === undefined ? null : 'scoped'
        const inspected = definition === undefined ? null : inspectDefinition(definition)
        const item = buildItem(name, registry, { history, current, includePresets })
        const agentVisibility = registry.agentViews.map((view) => {
          if (!view.available) return { id: view.id, available: false, visible: null, reason: view.reason }
          const visible = view.names.has(name)
          let conditional = null
          if (visible) {
            const executable = isExecutable(registry.tools, name, view.agent)
            if (executable !== null) conditional = executable === false
          }
          return {
            id: view.id,
            available: true,
            visible,
            conditional,
            basis: visible
              ? 'tools.definitions(agent) 含该名称；executable(name, agent) 用于区分带 when 条件的工具'
              : 'tools.definitions(agent) 不含该名称（被 restrict 限制、或不在该 Agent scope 链上）',
          }
        })
        const presetVisibility = registry.presetViews.map((view) => ({
          id: view.id,
          available: view.available,
          visible: view.available ? view.names.has(name) : null,
          ...(view.available ? {} : { reason: view.reason }),
        }))

        const historyDetail = history.available !== true
          ? unavailable(history.reason, history.hint)
          : history.byTool.get(name) === undefined
            ? unavailable('该工具在扫描窗口内没有任何调用记录', '不显示 0% 成功率或 0ms；扩大时间范围或会话数后再看')
            : (() => {
            const entry = history.byTool.get(name)
            const paired = entry.successes + entry.failures
            const clusters = [...entry.clusters.values()]
                .sort((left, right) => right.count - left.count || (right.lastAt ?? 0) - (left.lastAt ?? 0))
                .slice(0, clusterLimit)
                .map((cluster) => ({ key: cluster.key, kind: cluster.kind, count: cluster.count, firstAt: cluster.firstAt, lastAt: cluster.lastAt, example: cluster.example }))
            return {
              available: true,
              totals: history.totals,
              errorState: history.errorState,
              calls: entry === undefined ? 0 : entry.calls,
              successes: entry === undefined ? 0 : entry.successes,
              failures: entry === undefined ? 0 : entry.failures,
              unpaired: entry === undefined ? 0 : entry.unpaired,
              firstCallAt: entry === undefined ? null : entry.firstCallAt,
              lastCallAt: entry === undefined ? null : entry.lastCallAt,
              successRate: paired === 0
                ? unavailable('没有配对结果事件，成功率不可用')
                : { available: true, value: entry.successes / paired, paired },
              duration: entry === undefined ? unavailable('该工具在扫描窗口内没有配对时间戳') : durationSummary(entry.durations),
              errorClusters: clusters,
              failureSamples: history.samples.filter((sample) => sample.tool === name).slice(0, sampleLimit),
            }
          })()

        const fullParameters = definition === undefined ? null : boundedJson(definition.parameters, SCHEMA_BYTE_LIMIT)
        const outputSchema = definition !== undefined && definition.output !== null && typeof definition.output === 'object'
          ? boundedJson(definition.output.schema, OUTPUT_SCHEMA_BYTE_LIMIT)
          : null

        return {
          available: true,
          generatedAt: new Date().toISOString(),
          name,
          description: inspected === null ? '' : inspected.description,
          source: item.source,
          registered: item.registered,
          registeredWhere: item.registeredWhere,
          // Where the schema came from: the global registry, a scoped view, or
          // nowhere (a name seen only in history has no definition to read).
          schemaSource,
          definitionAvailable: inspected !== null,
          definition: inspected === null
            ? unavailable('该名称只出现在历史事件里，全局与 Scoped 注册视图都没有它的定义，因此 schema 不可读')
            : {
              available: true,
              descriptionLength: inspected.descriptionLength,
              parameterCount: inspected.parameterCount,
              deferLoading: inspected.deferLoading,
              timeoutMs: inspected.timeoutMs,
              hasExecute: inspected.hasExecute,
              hasOutput: inspected.hasOutput,
              schemaParsable: inspected.schemaParsable,
              definitionComplete: inspected.definitionComplete,
              issues: inspected.issues,
              timeoutBasis: 'timeoutMs 由宿主 tools 定义携带的协作超时预算；本模块不执行工具',
            },
          schema: definition === undefined
            ? unavailable('当前注册表中没有该名称')
            : {
              available: true,
              parameters: fullParameters,
              outputSchema,
              projection: registry.schemaProjection,
            },
          status: item.status,
          visibility: {
            currentAgent: current,
            agents: agentVisibility,
            presets: presetVisibility,
            basis: '注册=tools.definitions() 任一视图；可见=tools.definitions(agent)；可执行=tools.executable(name, agent)（无 toolSet 时带 when 条件的工具不可执行）',
          },
          checks: item.checks,
          history: historyDetail,
          probe: {
            executed: false,
            note: '未做执行探活：不调用 execute()、不调用 tools.resolve()（会评估 when 条件），只读注册表与历史事件',
          },
          notes: history.available === true && history.failuresWithoutIdentity > 0
            ? [`${history.failuresWithoutIdentity} 条失败事件不含 data.error 身份字段，错误按消息前 80 字符聚类`]
            : [],
        }
      },

      /** Compact totals for the overview page and the navigation badge. */
      'tools.summary': async (params) => {
        const days = util.numParam(params, 'days', { min: 1, max: 365, fallback: DEFAULTS.days })
        const to = Date.now()
        const from = to - days * DAY_MS
        const registry = await registrySnapshot({ includePresets: false })
        if (registry.available !== true) {
          return { available: false, reason: registry.reason, hint: registry.hint, generatedAt: new Date().toISOString() }
        }
        const history = await aggregateHistory({ from, to, maxSessions: 8, timeBudgetMs: 2000, sampleLimit: 3 })
        let issueCount = 0
        for (const definition of registry.globalByName.values()) {
          const inspected = inspectDefinition(definition)
          if (inspected.issues.some((issue) => issue.code !== 'description_missing')) issueCount += 1
        }
        let mcpCount = 0
        for (const name of registry.globalByName.keys()) if (name.startsWith('mcp__')) mcpCount += 1
        return {
          available: true,
          generatedAt: new Date().toISOString(),
          registry: {
            available: true,
            globalCount: registry.globalCount,
            mcpCount,
            definitionIssueCount: issueCount,
            liveAgents: registry.agentViews.length,
            schemaProjection: registry.schemaProjection,
          },
          currentAgent: resolveCurrentAgent(registry.agentViews, undefined),
          history: history.available === true
            ? {
              available: true,
              window: { from: new Date(from).toISOString(), to: new Date(to).toISOString(), days },
              scannedSessions: history.scannedSessions,
              truncated: history.truncated,
              calls: history.totals.calls,
              successes: history.totals.successes,
              failures: history.totals.failures,
              unpaired: history.totals.unpaired,
              errorState: history.errorState,
            }
            : unavailable(history.reason, history.hint),
          probes: { executed: false },
        }
      },
  }

  /**
   * Read one parameter with the same fallback the implementation applies. Raw
   * values are used on purpose: an invalid value makes the implementation
   * throw, and a throwing call is never cached, so a malformed request can only
   * cause a miss — never a wrong hit.
   * @param {unknown} value
   * @param {unknown} fallback
   * @returns {unknown}
   */
  function paramOr(value, fallback) {
    return value === undefined || value === null ? fallback : value
  }

  /**
   * Cache key for `tools.list`. Every parameter that changes the result is
   * included; the wall clock is not, so repeated loads of one window hit.
   * @param {Record<string, unknown>} params
   * @returns {string}
   */
  function listCacheKey(params) {
    const agentId = paramOr(params.agentId, null)
    return JSON.stringify([
      'tools.list',
      paramOr(params.days, DEFAULTS.days),
      paramOr(params.since, null),
      paramOr(params.until, null),
      paramOr(params.limit, DEFAULTS.limit),
      paramOr(params.includeHistory, true),
      paramOr(params.includePresets, false),
      agentId === '' ? null : agentId,
      paramOr(params.maxSessions, DEFAULTS.maxSessions),
      paramOr(params.timeBudgetMs, DEFAULTS.timeBudgetMs),
    ])
  }

  /** @param {Record<string, unknown>} params @returns {string} */
  function detailCacheKey(params) {
    const agentId = paramOr(params.agentId, null)
    return JSON.stringify([
      'tools.detail',
      paramOr(params.name, ''),
      paramOr(params.days, DEFAULTS.days),
      paramOr(params.since, null),
      paramOr(params.until, null),
      paramOr(params.includePresets, true),
      agentId === '' ? null : agentId,
      paramOr(params.clusters, DEFAULTS.clusters),
      paramOr(params.samples, DEFAULTS.samples),
      paramOr(params.maxSessions, DEFAULTS.maxSessions),
      paramOr(params.timeBudgetMs, DEFAULTS.timeBudgetMs),
    ])
  }

  /** @param {Record<string, unknown>} params @returns {string} */
  function summaryCacheKey(params) {
    return JSON.stringify(['tools.summary', paramOr(params.days, DEFAULTS.days)])
  }

  /** @type {Record<string, (params: Record<string, unknown>) => string>} */
  const CACHE_KEY_BUILDERS = {
    'tools.list': listCacheKey,
    'tools.detail': detailCacheKey,
    'tools.summary': summaryCacheKey,
  }

  /** Registry entry points: validate, then read through the cache. */
  const methods = {}
  for (const [name, implementation] of Object.entries(implementations)) {
    const keyBuilder = CACHE_KEY_BUILDERS[name]
    methods[name] = async (rawParams) => {
      const params = util.paramsObject(rawParams)
      if (keyBuilder === undefined) return implementation(params)
      const refresh = util.boolParam(params, 'refresh', false)
      return cached(keyBuilder(params), refresh, () => implementation(params))
    }
  }

  return {
    id: 'tools',
    title: 'nav.tools',
    order: 20,
    requires: ['tools', 'sessionQuery'],
    /** Module defaults; a numeric `config.cacheTtlMs` overrides the lifetime. */
    cacheDefaults: Object.freeze({ cacheTtlMs: CACHE_TTL_MS, cacheMaxEntries: CACHE_MAX_ENTRIES }),
    /** Cache instance, exposed for the performance tests and operator probes. */
    caches: { inventory: inventoryCache },
    async init() {
      if (configuredTtlMs <= 0) return
      // Warm the first page load after activation. A failed warm-up only logs:
      // the cache stays cold and the first request computes.
      scheduleWarmup(() => methods['tools.list'](PREWARM_PARAMS).catch((error) => {
        try {
          core.log?.warn?.(`tools prewarm failed: ${util.redact(String(error?.message ?? error), 160)}`)
        } catch {
          // A logger failure must not turn into an unhandled rejection.
        }
      }))
    },
    probe: () => {
      const tools = service('tools')
      if (tools === undefined || toolsApiKind(tools) === null) {
        return { state: 'BLOCKED', detail: '宿主未提供 tools 服务（getAll/definitions）' }
      }
      const query = service('sessionQuery')
      if (query === undefined || typeof query.listSessions !== 'function' || (typeof query.readSession !== 'function' && typeof query.observeSession !== 'function')) {
        return { state: 'PARTIAL', detail: '没有 sessionQuery：历史调用统计不可用（清单与三层状态仍可用）' }
      }
      return { state: 'FULL', detail: '' }
    },
    methods,
  }
}
