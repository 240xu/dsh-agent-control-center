/**
 * E · Agent information — read-only Agent and preset metadata, redacted
 * configuration export, and an import pipeline that writes only this plugin's
 * own state.
 *
 * Data sources (all read-only):
 *   - `agents.list()` live Agent handles (status, ctx, model, session);
 *   - `agentPresets.list()/remoteExportList()/readDocument()/compositionInventory()/
 *     inspectCompositions()/acquireScope()` preset metadata and compositions;
 *   - `agentDefaultModel.currentSelection()` the deployment default model;
 *   - `sessionQuery.listSessions()/readTitle()` titles and `header.agentPreset`
 *     session counts;
 *   - module A (`agents.*`) for the AGENTS.md instruction chain — this module
 *     never re-implements instruction-file discovery.
 *
 * Redaction discipline (COMPAT-HOST §8.2): no host configuration value and no
 * credential value is ever returned, logged, or exported. Preset compositions
 * are YAML text, so secret-shaped assignment lines and token-shaped strings are
 * masked before leaving this module. `settings.describe()` and `credentials`
 * are deliberately never called.
 *
 * Import discipline (PROMPT-FINAL §4 E1-6): `meta.importApply` writes only the
 * plugin's own storage root. Host configuration has no safe public write path
 * for this document format (preset rows are structural Loader configuration,
 * not volatile settings), so host writes report `{available:false,
 * code:'not_supported'}` instead of pretending success.
 *
 * @module dsh-agent-control-center/modules/meta
 */
import path from 'node:path'
import { ensureDir, writeJsonAtomic } from '../core/atomic.js'
import { isExecutable, readDefinitions, toolsApiKind } from '../core/tools-view.js'

const EXPORT_SCHEMA_VERSION = 1
const EXPORT_KIND = 'dsh-agent-control-center/config-export'
const MAX_IMPORT_DOCUMENT_BYTES = 512 * 1024
const MAX_SNAPSHOT_BYTES = 128 * 1024
const MAX_PRESET_DOCUMENT_BYTES = 64 * 1024
const MAX_LIST_ITEMS = 200
const MAX_COMPOSITION_ROWS = 16
const MAX_LINE_DIFF_CELLS = 250_000
const MAX_LINE_DIFF_LINES = 2000
const MAX_NAME = 200

/** Field names whose values must never leave this module (case-insensitive). */
const SECRET_KEY = /(api[-_]?key|apikey|access[-_]?key|secret|token|password|passwd|credential|authorization|cookie|session[-_]?key|private[-_]?key)/i
/** Token-shaped strings masked wherever they appear. */
const SECRET_VALUE = /\b(?:sk|pk|ghp|gho|ghu|npm|xox[baprs]|AKIA)[A-Za-z0-9_-]{8,}\b/g

const AGENTS_MD_ATTEMPTS = ['agents.list']

export default function createModule(core) {
  const { util, errors, storage } = core

  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  function unavailable(reason, hint) {
    return { available: false, reason: String(reason), ...(hint === undefined ? {} : { hint: String(hint) }) }
  }

  function text(value) {
    return typeof value === 'string' ? value : ''
  }

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  }

  /** @param {unknown} value @param {number} [max] @returns {string} */
  function redactText(value, max = 400) {
    return util.redact(String(value ?? ''), max)
      .replace(SECRET_VALUE, '[redacted]')
      .replace(/((?:api[-_]?key|apikey|secret|token|password|passwd|credential|authorization)\s*[:=]\s*)(["']?)[^\s"',}]+/gi, (_match, prefix, quote) => `${prefix}${quote}[redacted]`)
  }

  /**
   * Mask secret-shaped YAML assignment lines in a preset composition without
   * touching structural rows. The composition is still shown verbatim except
   * for the masked values.
   * @param {string} content
   */
  function redactYaml(content) {
    return String(content ?? '')
      .split('\n')
      .map((line) => {
        const assignment = line.match(/^(\s*(?:-\s*)*)([A-Za-z0-9_.-]+)(\s*:\s*)(.*)$/)
        if (assignment !== null && SECRET_KEY.test(assignment[2])) {
          return `${assignment[1]}${assignment[2]}${assignment[3]}[redacted]`
        }
        return line.replace(SECRET_VALUE, '[redacted]')
      })
      .join('\n')
  }

  /**
   * Whitelist-oriented recursive sanitizer for values assembled from host
   * objects: secret-named keys become `[redacted]`, strings are masked, and
   * depth/length are bounded.
   * @param {unknown} value
   * @param {number} [depth]
   * @returns {unknown}
   */
  function sanitize(value, depth = 0) {
    if (depth > 6) return '[truncated]'
    if (value === null || value === undefined) return null
    if (typeof value === 'string') return redactText(value, 200_000)
    if (typeof value === 'number' || typeof value === 'boolean') return value
    if (Array.isArray(value)) return value.slice(0, MAX_LIST_ITEMS).map((item) => sanitize(item, depth + 1))
    if (typeof value === 'object') {
      const out = Object.create(null)
      for (const [key, item] of Object.entries(value)) {
        if (SECRET_KEY.test(key)) out[key] = '[redacted]'
        else out[key] = sanitize(item, depth + 1)
      }
      return out
    }
    return null
  }

  /** `parent` is an ancestor of (or equal to) `target`. */
  function isAncestorOrEqual(parent, target) {
    const relative = path.relative(path.resolve(parent), path.resolve(target))
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  }

  function dshHome() {
    const configured = core.config?.dshHome
    if (typeof configured === 'string' && configured.length > 0) return configured
    const env = process.env.DSH_HOME
    return typeof env === 'string' && env.length > 0 ? env : null
  }

  // -------------------------------------------------------------------------
  // Host reads
  // -------------------------------------------------------------------------

  /** @returns {{ available: true, items: any[] } | { available: false, reason: string, hint?: string }} */
  async function liveAgents() {
    const agents = service('agents')
    if (agents === undefined || typeof agents.list !== 'function') {
      return unavailable('宿主未提供 agents 服务（或缺少 list 方法）', 'Agent 列表只能来自宿主运行时注册表')
    }
    try {
      const listed = await Promise.resolve(agents.list())
      if (!Array.isArray(listed)) return unavailable('agents.list() 未返回数组')
      return { available: true, items: listed.filter((agent) => agent !== null && typeof agent === 'object') }
    } catch (error) {
      return unavailable('读取 Agent 列表失败', redactText(error?.message ?? error, 200))
    }
  }

  /** @returns {{ available: true, rows: any[], source: string } | { available: false, reason: string, hint?: string }} */
  async function presetRoster() {
    const presets = service('agentPresets')
    if (presets === undefined) return unavailable('宿主未提供 agentPresets 服务', '预设清单与详情的唯一来源是宿主预设注册表')
    try {
      if (typeof presets.remoteExportList === 'function') {
        const roster = await Promise.resolve(presets.remoteExportList())
        const rows = roster !== null && typeof roster === 'object' && Array.isArray(roster.presets) ? roster.presets : undefined
        if (rows !== undefined) {
          return { available: true, rows: rows.filter(isPlainObject), source: 'agentPresets.remoteExportList()（含 isDefault）' }
        }
      }
      if (typeof presets.list === 'function') {
        const rows = await Promise.resolve(presets.list())
        if (Array.isArray(rows)) return { available: true, rows: rows.filter(isPlainObject), source: 'agentPresets.list()' }
      }
      return unavailable('agentPresets 服务既没有可用的 remoteExportList() 也没有 list()')
    } catch (error) {
      return unavailable('读取预设清单失败', redactText(error?.message ?? error, 200))
    }
  }

  /** @returns {{ available: true, records: any[] } | { available: false, reason: string, hint?: string }} */
  const SESSIONS_CACHE_TTL_MS = 60_000
  /** Cold first load budget: never hold the Runtime panel hostage to a slow index scan. */
  const SESSIONS_COLD_BUDGET_MS = 3000
  let sessionsCache = null
  let sessionsInflight = null
  function startSessionRefresh() {
    if (sessionsInflight !== null) return sessionsInflight
    const run = readSessionRecords().then((value) => {
      if (value !== null && value.available === true) {
        sessionsCache = { at: Date.now(), value }
      }
      sessionsInflight = null
      return value
    }, (error) => {
      sessionsInflight = null
      return unavailable(String(error?.message ?? error))
    })
    sessionsInflight = run
    return run
  }

  /**
   * Stale-while-revalidate: fresh cache (<60s) returns immediately; expired cache
   * is served while a background refresh runs; an empty cold cache waits at most
   * 3s and otherwise reports "loading in background" instead of blocking 15s+.
   * @returns {Promise<{ available: boolean, records?: any[], stale?: boolean, reason?: string, hint?: string }>}
   */
  async function sessionRecords() {
    if (sessionsCache !== null && Date.now() - sessionsCache.at < SESSIONS_CACHE_TTL_MS) {
      return sessionsCache.value
    }
    const refreshing = startSessionRefresh()
    if (sessionsCache !== null) {
      return { ...sessionsCache.value, stale: true }
    }
    let timer = null
    const raced = await Promise.race([
      refreshing,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), SESSIONS_COLD_BUDGET_MS)
        timer.unref?.()
      }),
    ]).finally(() => { if (timer !== null) clearTimeout(timer) })
    if (raced !== null) return raced
    return unavailable('会话索引仍在后台加载，稍后自动刷新即可查看会话统计', 'Agent 列表、预设与模型信息不受影响')
  }

  async function readSessionRecords() {
    const query = service('sessionQuery')
    if (query === undefined || typeof query.listSessions !== 'function') {
      return unavailable('宿主未提供 sessionQuery 服务（或缺少 listSessions）', '会话数、标题与工作目录来自会话查询')
    }
    try {
      const listed = await Promise.resolve(query.listSessions())
      if (!Array.isArray(listed)) return unavailable('sessionQuery.listSessions() 未返回数组')
      return { available: true, records: listed }
    } catch (error) {
      return unavailable('读取会话列表失败', redactText(error?.message ?? error, 200))
    }
  }

  /** @param {string} agentId */
  /**
   * Resolve titles for many agent ids in one corpus observation when the host
   * offers `sessionQuery.readTitleSnapshots` (folds once for the whole batch).
   * Calling readTitle concurrently per id made the host reload the same giant
   * session logs 20+ times and stalled the event loop for tens of seconds.
   * @param {string[]} ids
   * @returns {Promise<Map<string, object>>} id -> title envelope ({ available, value } | unavailable)
   */
  async function titlesFor(ids) {
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))]
    const result = new Map()
    const missing = []
    for (const id of unique) {
      const hit = titleCache.get(id)
      if (hit !== undefined && Date.now() - hit.at < TITLE_CACHE_TTL_MS) result.set(id, hit.value)
      else missing.push(id)
    }
    const query = service('sessionQuery')
    if (missing.length === 0) return result
    if (query !== undefined && typeof query.readTitleSnapshots === 'function') {
      try {
        let timer = null
        const rows = await Promise.race([
          Promise.resolve(query.readTitleSnapshots(missing)),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('readTitleSnapshots timeout')), 12_000); timer.unref?.() }),
        ]).finally(() => { if (timer !== null) clearTimeout(timer) })
        const items = Array.isArray(rows) ? rows : []
        missing.forEach((id, index) => {
          const entry = items[index]
          let envelope
          if (entry !== null && typeof entry === 'object' && entry.status === 'fulfilled') {
            const value = entry.value
            const title = value !== null && typeof value === 'object' ? value.title : undefined
            envelope = { available: true, value: typeof title === 'string' && title.length > 0 ? redactText(title, MAX_NAME) : null }
          } else {
            envelope = unavailable('读取会话标题失败', redactText(String(entry?.reason?.message ?? entry?.reason ?? 'rejected'), 160))
          }
          titleCache.set(id, { at: Date.now(), value: envelope })
          result.set(id, envelope)
        })
        return result
      } catch {
        // Fall through to bounded-concurrency readTitle below.
      }
    }
    // Bounded concurrency (3 at a time) with a per-id timeout so one giant
    // session cannot block the whole Agents view or pin memory.
    let cursor = 0
    const worker = async () => {
      while (cursor < missing.length) {
        const id = missing[cursor]
        cursor += 1
        const envelope = await Promise.race([
          titleOf(id),
          new Promise((resolve) => {
            const timer = setTimeout(() => resolve(unavailable('读取会话标题超时')), 4000)
            timer.unref?.()
          }),
        ])
        result.set(id, envelope)
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, missing.length) }, () => worker()))
    return result
  }

  const TITLE_CACHE_TTL_MS = 30_000
  const titleCache = new Map()
  const titleInflight = new Map()
  async function titleOf(agentId) {
    const hit = titleCache.get(agentId)
    if (hit !== undefined && Date.now() - hit.at < TITLE_CACHE_TTL_MS) return hit.value
    if (titleInflight.has(agentId)) return titleInflight.get(agentId)
    const promise = readTitleUncached(agentId).then((value) => {
      titleCache.set(agentId, { at: Date.now(), value })
      titleInflight.delete(agentId)
      return value
    }, (error) => {
      titleInflight.delete(agentId)
      throw error
    })
    titleInflight.set(agentId, promise)
    return promise
  }

  async function readTitleUncached(agentId) {
    const query = service('sessionQuery')
    if (query === undefined || typeof query.readTitle !== 'function') {
      return unavailable('宿主未提供 sessionQuery.readTitle()')
    }
    try {
      const snapshot = await Promise.resolve(query.readTitle(agentId))
      const title = snapshot !== null && typeof snapshot === 'object' ? snapshot.title : undefined
      return { available: true, value: typeof title === 'string' && title.length > 0 ? redactText(title, MAX_NAME) : null }
    } catch (error) {
      return unavailable('读取会话标题失败', redactText(error?.message ?? error, 160))
    }
  }

  function defaultModel() {
    const service_ = service('agentDefaultModel')
    if (service_ === undefined || typeof service_.currentSelection !== 'function') {
      return unavailable('宿主未提供 agentDefaultModel.currentSelection()')
    }
    try {
      const selection = service_.currentSelection()
      if (!isPlainObject(selection) || typeof selection.provider !== 'string' || typeof selection.model !== 'string') {
        return unavailable('agentDefaultModel.currentSelection() 没有返回 provider/model')
      }
      return {
        available: true,
        value: {
          provider: redactText(selection.provider, 120),
          model: redactText(selection.model, 120),
          ...(typeof selection.reasoningEffort === 'string' ? { reasoningEffort: redactText(selection.reasoningEffort, 60) } : {}),
        },
        basis: 'agentDefaultModel.currentSelection()',
      }
    } catch (error) {
      return unavailable('读取默认模型失败', redactText(error?.message ?? error, 160))
    }
  }

  /** Preset a live Agent is composed from (`agentPresets.composedPreset(agent.ctx)`). */
  function presetOfAgent(agent) {
    const presets = service('agentPresets')
    if (presets === undefined || typeof presets.composedPreset !== 'function' || agent.ctx === undefined) {
      return unavailable('无法读取该 Agent 的预设（agentPresets.composedPreset 不可用）')
    }
    try {
      const id = presets.composedPreset(agent.ctx)
      if (typeof id !== 'string' || id.length === 0) return unavailable('该 Agent 没有绑定预设（可能由非预设组合创建）')
      return { available: true, value: id, basis: 'agentPresets.composedPreset(agent.ctx)' }
    } catch (error) {
      return unavailable('读取 Agent 预设失败', redactText(error?.message ?? error, 160))
    }
  }

  /** Model selection of a live Agent (`agent.model.current()`). */
  function modelOfAgent(agent) {
    try {
      if (agent.model !== undefined && typeof agent.model.current === 'function') {
        const selection = agent.model.current()
        if (isPlainObject(selection) && typeof selection.provider === 'string' && typeof selection.model === 'string') {
          return {
            available: true,
            value: {
              provider: redactText(selection.provider, 120),
              model: redactText(selection.model, 120),
              ...(typeof selection.reasoningEffort === 'string' ? { reasoningEffort: redactText(selection.reasoningEffort, 60) } : {}),
            },
            basis: 'agent.model.current()',
          }
        }
        const options = agent.options
        if (isPlainObject(options) && typeof options.provider === 'string' && typeof options.model === 'string') {
          return {
            available: true,
            value: { provider: redactText(options.provider, 120), model: redactText(options.model, 120) },
            basis: 'agent.options（尚未记录 model/selection，回退到创建选项）',
          }
        }
        return unavailable('该 Agent 还没有确定的模型选择', '会话尚未开始或事件里没有 model/selection')
      }
      return unavailable('Agent 句柄没有 model.current()')
    } catch (error) {
      return unavailable('读取 Agent 模型失败', redactText(error?.message ?? error, 160))
    }
  }

  /** Visible tool count for one Agent (`tools.definitions(agent)`), never executes. */
  function toolCountOf(agent) {
    const tools = service('tools')
    if (tools === undefined || toolsApiKind(tools) === null) {
      return unavailable('宿主未提供 tools 服务')
    }
    try {
      const definitions = readDefinitions(tools, agent).definitions
      return {
        available: true,
        value: Array.isArray(definitions) ? definitions.length : 0,
        basis: 'Agent 作用域可见数（readDefinitions(agent)；0.2.3 起为 getAll(agent)）（统计口径为可见工具，不是执行探活）',
      }
    } catch (error) {
      return unavailable('读取 Agent 可见工具失败', redactText(error?.message ?? error, 160))
    }
  }

  /** Composition rows for every preset (`agentPresets.compositionInventory()`). */
  async function compositionInventory() {
    const presets = service('agentPresets')
    if (presets === undefined || typeof presets.compositionInventory !== 'function') {
      return unavailable('宿主 agentPresets 服务没有 compositionInventory()')
    }
    try {
      const rows = await Promise.resolve(presets.compositionInventory())
      if (!Array.isArray(rows)) return unavailable('compositionInventory() 未返回数组')
      const byId = new Map()
      for (const row of rows) {
        if (isPlainObject(row) && typeof row.id === 'string') byId.set(row.id, row)
      }
      return { available: true, byId, total: rows.length }
    } catch (error) {
      return unavailable('读取预设构成失败', redactText(error?.message ?? error, 200))
    }
  }

  /** One preset document (`agentPresets.readDocument()`), masked for display/export. */
  async function presetDocument(presetId) {
    const presets = service('agentPresets')
    if (presets === undefined || typeof presets.readDocument !== 'function') {
      return unavailable('宿主 agentPresets 服务没有 readDocument()')
    }
    try {
      const document = await Promise.resolve(presets.readDocument(presetId))
      const content = text(document?.content)
      const bytes = Buffer.byteLength(content, 'utf8')
      const masked = redactYaml(content)
      return {
        available: true,
        content: bytes > MAX_PRESET_DOCUMENT_BYTES ? `${masked.slice(0, MAX_PRESET_DOCUMENT_BYTES)}\n…（已截断）` : masked,
        bytes,
        truncated: bytes > MAX_PRESET_DOCUMENT_BYTES,
        name: text(document?.name),
        description: redactText(document?.description ?? '', 400),
        basis: 'agentPresets.readDocument()（YAML 文本，敏感行已遮蔽）',
      }
    } catch (error) {
      const code = text(error?.code)
      return {
        available: false,
        notFound: code === 'agent-preset/not-found',
        reason: `读取预设文档失败：${redactText(error?.message ?? error, 200)}`,
        hint: code.length > 0 ? `宿主错误码 ${code}` : undefined,
      }
    }
  }

  /**
   * Visible/conditional tool counts per preset, read through a leased preset
   * scope (`agentPresets.acquireScope()` → `tools.definitions(key)`). The lease
   * is always disposed; conditional detection uses `tools.executable(name, key)`
   * which does not evaluate `when` conditions.
   * @param {string[]} presetIds
   */
  async function toolsForPresets(presetIds) {
    const tools = service('tools')
    const presets = service('agentPresets')
    if (tools === undefined || toolsApiKind(tools) === null) {
      return { available: false, reason: '宿主未提供 tools 服务', results: new Map() }
    }
    if (presets === undefined || typeof presets.acquireScope !== 'function') {
      return { available: false, reason: '宿主 agentPresets 服务没有 acquireScope()，无法读取预设作用域工具', results: new Map() }
    }
    const results = new Map()
    for (const presetId of presetIds) {
      let lease
      try {
        lease = await presets.acquireScope(presetId)
        const definitions = readDefinitions(tools, lease.key).definitions
        const names = Array.isArray(definitions) ? definitions.map((definition) => text(definition?.name)).filter((name) => name.length > 0) : []
        let conditional = null
        const capabilityKnown = typeof tools?.executable === 'function' || typeof tools?.get === 'function'
        if (capabilityKnown) {
          conditional = 0
          for (const name of names) {
            const executable = isExecutable(tools, name, lease.key)
            if (executable === null) {
              conditional = null
              break
            }
            if (executable === false) conditional += 1
          }
        }
        results.set(presetId, { available: true, visible: names.length, conditional, basis: '作用域可见数（readDefinitions(lease.key)；0.2.3 起为 getAll）；acquireScope 租约已释放' })
      } catch (error) {
        results.set(presetId, unavailable('读取预设可见工具失败', redactText(error?.message ?? error, 160)))
      } finally {
        if (lease !== undefined && typeof lease[Symbol.asyncDispose] === 'function') {
          try {
            await lease[Symbol.asyncDispose]()
          } catch {
            // Lease disposal must never fail the read.
          }
        }
      }
    }
    return { available: true, results }
  }

  /** Session counts grouped by `header.agentPreset`. */
  function sessionsByPreset(records) {
    const counts = new Map()
    let total = 0
    for (const record of records) {
      total += 1
      const preset = record?.header?.agentPreset
      if (typeof preset === 'string' && preset.length > 0) counts.set(preset, (counts.get(preset) ?? 0) + 1)
    }
    return { counts, total }
  }

  // -------------------------------------------------------------------------
  // AGENTS.md chain (module A)
  // -------------------------------------------------------------------------

  /** @param {unknown} value @returns {Array<{ path: string, exists: boolean, inChain: boolean | null, scope: string | null }> | undefined} */
  function normalizeInstructionFiles(value) {
    if (value === null || value === undefined) return undefined
    if (Array.isArray(value)) return normalizeInstructionRows(value)
    if (!isPlainObject(value)) return undefined
    for (const key of ['files', 'items', 'documents', 'entries']) {
      const candidate = value[key]
      if (Array.isArray(candidate)) return normalizeInstructionRows(candidate)
    }
    return undefined
  }

  /** @param {any[]} rows */
  function normalizeInstructionRows(rows) {
    const files = []
    for (const row of rows) {
      if (!isPlainObject(row)) continue
      let filePath = ''
      for (const key of ['path', 'filePath', 'absolutePath', 'file', 'relativePath', 'target']) {
        if (typeof row[key] === 'string' && row[key].length > 0) {
          filePath = row[key]
          break
        }
      }
      if (filePath.length === 0) continue
      const exists = row.exists === false || row.present === false || row.hasFile === false ? false : true
      let inChain = null
      for (const key of ['inChain', 'inEffectiveChain', 'inEffectChain', 'active', 'enabled', 'effective']) {
        if (typeof row[key] === 'boolean') {
          inChain = row[key]
          break
        }
      }
      const scopeCandidate = row.scope ?? row.kind ?? row.source ?? row.category
      const scope = typeof scopeCandidate === 'string' ? scopeCandidate : isPlainObject(scopeCandidate) ? text(scopeCandidate.name) || null : null
      files.push({ path: filePath, exists, inChain, scope })
    }
    return files.slice(0, 100)
  }

  /**
   * The instruction chain belongs to module A (AGENTS.md). Try its sibling
   * methods in contract order; never re-implement discovery here. Module A's
   * `agents.list` accepts `{ cwd }`, so an Agent's own working directory can be
   * asked for directly instead of inferring the chain from file paths.
   * @param {string | null} [cwd]
   */
  const CHAIN_CACHE_TTL_MS = 10_000
  const chainCache = new Map()
  const chainInflight = new Map()
  async function instructionChain(cwd = null) {
    const key = typeof cwd === 'string' && cwd.length > 0 ? cwd : ''
    const hit = chainCache.get(key)
    if (hit !== undefined && Date.now() - hit.at < CHAIN_CACHE_TTL_MS) return hit.value
    if (chainInflight.has(key)) return chainInflight.get(key)
    const promise = computeInstructionChain(cwd).then((value) => {
      chainCache.set(key, { at: Date.now(), value })
      chainInflight.delete(key)
      return value
    }, (error) => {
      chainInflight.delete(key)
      throw error
    })
    chainInflight.set(key, promise)
    return promise
  }

  async function computeInstructionChain(cwd = null) {
    if (core.registry === undefined || typeof core.registry.dispatch !== 'function') {
      return unavailable('模块注册表尚未就绪，无法查询 AGENTS.md 指令链')
    }
    const params = typeof cwd === 'string' && cwd.length > 0 ? { cwd } : {}
    let hint
    for (const method of AGENTS_MD_ATTEMPTS) {
      let value
      try {
        value = await core.registry.dispatch(method, params, { internal: true })
      } catch (error) {
        hint = `${method}：${redactText(error?.message ?? error, 160)}`
        continue
      }
      const files = normalizeInstructionFiles(value)
      if (files !== undefined) {
        return {
          available: true,
          source: method,
          cwd: typeof value?.cwd === 'string' ? value.cwd : cwd,
          files,
          warnings: Array.isArray(value?.warnings) ? value.warnings.slice(0, 10).map((warning) => redactText(warning, 200)) : [],
        }
      }
      hint = `${method} 的返回不含文件清单`
    }
    return unavailable('模块 A（AGENTS.md）没有提供可用的文件清单', hint)
  }

  /** @param {{ available: boolean, source?: string, files?: any[], reason?: string, hint?: string }} chain */
  function agentsMdBlock(chain) {
    if (chain.available !== true) return unavailable(chain.reason, chain.hint)
    const files = chain.files ?? []
    const present = files.some((file) => file.exists === true)
    const flagged = files.filter((file) => file.inChain !== null)
    return {
      available: true,
      source: chain.source,
      fileCount: files.length,
      present,
      inChain: flagged.length === 0 ? null : flagged.some((file) => file.inChain === true),
      basis: flagged.length === 0
        ? '模块 A 提供文件清单但未提供生效链标记；是否在生效链上未知'
        : '模块 A 的文件清单与生效链标记',
      files,
    }
  }

  /** @param {any} chain @param {string | null} cwd @param {string | null} home @param {string|null} agentId */
  function agentsMdForAgent(chain, cwd, home, agentId) {
    if (chain.available !== true) return unavailable(chain.reason, chain.hint)
    const files = chain.files ?? []
    const relevant = cwd !== null || home !== null
      ? files.filter((file) => (cwd !== null && isAncestorOrEqual(path.dirname(path.resolve(file.path)), cwd))
        || (home !== null && isAncestorOrEqual(home, file.path)))
      : files
    const present = relevant.some((file) => file.exists === true)
    const flagged = relevant.filter((file) => file.inChain !== null)
    return {
      available: true,
      agentId,
      present,
      inChain: flagged.length === 0 ? null : flagged.some((file) => file.inChain === true),
      files: relevant.slice(0, 10).map((file) => ({ path: file.path, exists: file.exists, inChain: file.inChain, scope: file.scope })),
      basis: `模块 A ${chain.source}（${cwd === null ? '默认工作目录' : 'cwd=' + cwd}）：存在性取文件清单，生效链取 inEffectiveChain`,
    }
  }

  // -------------------------------------------------------------------------
  // Preset / Agent item assembly
  // -------------------------------------------------------------------------

  /** @param {any} row */
  function presetItemBase(row, extra) {
    return {
      id: text(row.id),
      name: text(row.name) || null,
      description: text(row.description) === '' ? null : redactText(row.description, 400),
      order: typeof row.order === 'number' ? row.order : null,
      isDefault: row.isDefault === true,
      broken: text(row.broken) === '' ? null : redactText(row.broken, 400),
      ...extra,
    }
  }

  /** @param {any} composition */
  function compositionBlock(composition) {
    if (composition === undefined || composition === null) return unavailable('宿主没有提供该预设的构成明细')
    if (composition.available === false) return unavailable(composition.reason ?? '预设构成不可用', composition.hint)
    const rows = Array.isArray(composition.rows) ? composition.rows : []
    return {
      available: true,
      rowCount: rows.length,
      rows: rows.slice(0, MAX_COMPOSITION_ROWS).map((row) => ({
        entryId: typeof row.entryId === 'string' ? row.entryId : null,
        moduleName: text(row.moduleName),
        enabled: row.enabled === 'conditional' ? 'conditional' : row.enabled === true,
        ...(typeof row.condition === 'string' ? { condition: redactText(row.condition, 200) } : {}),
        ...(typeof row.fiberState === 'string' ? { fiberState: row.fiberState } : {}),
      })),
      truncated: rows.length > MAX_COMPOSITION_ROWS,
      basis: 'agentPresets.compositionInventory()（模块名即预设"来源"）',
    }
  }

  /** @param {Map<string, any>} modelsByPreset @param {string} presetId */
  function modelForPreset(modelsByPreset, presetId) {
    const found = modelsByPreset.get(presetId)
    if (found !== undefined) return found
    return unavailable(
      '该预设当前没有活跃 Agent，无法读取其组合内的 model 配置',
      '预设模型来自组合行；只有 active Agent 能通过 agent.model.current()/serviceFor 读到。请在宿主设置页确认',
    )
  }

  /** @param {number} count */
  function sessionCountBlock(counts, presetId, available) {
    if (available !== true) return unavailable('宿主未提供 sessionQuery，会话数不可用')
    const value = counts.counts.get(presetId) ?? 0
    return { available: true, value, basis: 'header.agentPreset 与该预设相同的会话数（含未归档与已归档）' }
  }

  // -------------------------------------------------------------------------
  // Import document parsing / diff
  // -------------------------------------------------------------------------

  /** @param {unknown} value @param {string} name */
  function requireString(value, name, max = MAX_NAME) {
    if (typeof value !== 'string' || value.length === 0) throw errors.badRequest(`document.${name} 必须是非空字符串`)
    if (value.length > max) throw errors.badRequest(`document.${name} 超长（>${max}）`)
    return value
  }

  /** @param {unknown} value */
  function presetRowsOf(document) {
    const raw = document?.presets
    if (Array.isArray(raw)) return raw
    if (isPlainObject(raw) && Array.isArray(raw.items)) return raw.items
    return []
  }

  /** @param {unknown} value */
  function agentRowsOf(document) {
    const raw = document?.agents
    return Array.isArray(raw) ? raw : []
  }

  /** @param {unknown} row @param {number} index */
  function normalizeImportPreset(row, index) {
    if (!isPlainObject(row)) throw errors.badRequest(`document.presets[${index}] 不是对象`)
    const id = requireString(row.id, `presets[${index}].id`)
    const target = {
      id,
      name: typeof row.name === 'string' ? row.name.slice(0, MAX_NAME) : null,
      description: typeof row.description === 'string' ? row.description.slice(0, 2000) : null,
      order: typeof row.order === 'number' && Number.isFinite(row.order) ? row.order : null,
      content: null,
      isDefault: row.isDefault === true,
      broken: typeof row.broken === 'string' ? row.broken.slice(0, 500) : null,
    }
    const documentBlock = isPlainObject(row.document) ? row.document : undefined
    if (documentBlock !== undefined && typeof documentBlock.content === 'string') target.content = documentBlock.content
    else if (typeof row.content === 'string') target.content = row.content
    if (target.content !== null && target.content.length > MAX_PRESET_DOCUMENT_BYTES) {
      throw errors.badRequest(`document.presets[${index}].document.content 超长（>${MAX_PRESET_DOCUMENT_BYTES} 字节）`)
    }
    return target
  }

  /** @param {unknown} value */
  function normalizeImportModels(value) {
    if (!isPlainObject(value)) return null
    const source = isPlainObject(value.default) ? value.default : value
    if (typeof source.provider !== 'string' || typeof source.model !== 'string') return null
    return {
      provider: source.provider.slice(0, 120),
      model: source.model.slice(0, 120),
      ...(typeof source.reasoningEffort === 'string' ? { reasoningEffort: source.reasoningEffort.slice(0, 60) } : {}),
    }
  }

  /**
   * Validate the import envelope and detach the fields the diff needs. Unknown
   * fields are ignored; nothing from the document is trusted for field access.
   * @param {unknown} document
   */
  function parseImportDocument(document) {
    if (!isPlainObject(document)) throw errors.badRequest('document 必须是导出对象')
    const size = Buffer.byteLength(JSON.stringify(document), 'utf8')
    if (size > MAX_IMPORT_DOCUMENT_BYTES) {
      throw new errors.ApiError('too_large', `导入文档超限（${size} 字节 > ${MAX_IMPORT_DOCUMENT_BYTES} 字节）`)
    }
    if (document.schemaVersion !== EXPORT_SCHEMA_VERSION) {
      throw errors.badRequest(
        `不支持的 schemaVersion：${JSON.stringify(document.schemaVersion)}（本插件支持 ${EXPORT_SCHEMA_VERSION}）`,
        { hint: '只接受本插件 meta.export 生成的文档' },
      )
    }
    const rawPresets = presetRowsOf(document)
    const presets = rawPresets.map((row, index) => normalizeImportPreset(row, index))
    const seen = new Set()
    for (const preset of presets) {
      if (seen.has(preset.id)) throw errors.badRequest(`document.presets 含重复 id：${preset.id}`)
      seen.add(preset.id)
    }
    const agents = []
    for (const row of agentRowsOf(document)) {
      if (!isPlainObject(row)) continue
      if (typeof row.id !== 'string' || row.id.length === 0) continue
      agents.push({
        id: row.id.slice(0, MAX_NAME),
        preset: typeof row.preset === 'string' ? row.preset.slice(0, MAX_NAME) : null,
        status: typeof row.status === 'string' ? row.status.slice(0, 40) : null,
      })
    }
    return {
      document,
      size,
      kind: typeof document.kind === 'string' ? document.kind.slice(0, 120) : null,
      exportedAt: typeof document.exportedAt === 'string' ? document.exportedAt.slice(0, 60) : null,
      presets,
      agents,
      models: normalizeImportModels(document.models),
    }
  }

  /** @param {any} target @param {any} current */
  function presetFieldDiff(target, current) {
    const fields = []
    const pairs = [
      ['name', current?.name ?? null, target.name],
      ['description', current?.description ?? null, target.description],
      ['order', typeof current?.order === 'number' ? current.order : null, target.order],
    ]
    for (const [field, before, after] of pairs) {
      if (before === after) continue
      if (before === null && (after === null || after === '')) continue
      if (after === null && before === '') continue
      fields.push({ field, current: before, target: after, changed: true })
    }
    return fields
  }

  /**
   * Line diff with common-prefix/suffix stripping and an LCS middle. Massive
   * middles fall back to a counted summary instead of quadratic work.
   * @param {string} currentText
   * @param {string} targetText
   */
  function diffLines(currentText, targetText) {
    const currentLines = String(currentText ?? '').split('\n')
    const targetLines = String(targetText ?? '').split('\n')
    let start = 0
    while (start < currentLines.length && start < targetLines.length && currentLines[start] === targetLines[start]) start += 1
    let currentEnd = currentLines.length
    let targetEnd = targetLines.length
    while (currentEnd > start && targetEnd > start && currentLines[currentEnd - 1] === targetLines[targetEnd - 1]) {
      currentEnd -= 1
      targetEnd -= 1
    }
    const left = currentLines.slice(start, currentEnd)
    const right = targetLines.slice(start, targetEnd)
    if (left.length === 0 && right.length === 0) return { changed: false, added: [], removed: [], truncated: false }
    if (left.length > MAX_LINE_DIFF_LINES || right.length > MAX_LINE_DIFF_LINES || left.length * right.length > MAX_LINE_DIFF_CELLS) {
      return {
        changed: true,
        added: right.slice(0, 40).map((line, index) => ({ line: start + index + 1, text: redactText(line, 240) })),
        removed: left.slice(0, 40).map((line, index) => ({ line: start + index + 1, text: redactText(line, 240) })),
        truncated: true,
        addedCount: right.length,
        removedCount: left.length,
      }
    }
    const rows = left.length
    const columns = right.length
    const dp = Array.from({ length: rows + 1 }, () => new Uint32Array(columns + 1))
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = columns - 1; j >= 0; j -= 1) {
        dp[i][j] = left[i] === right[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
    const added = []
    const removed = []
    let i = 0
    let j = 0
    while (i < rows && j < columns) {
      if (left[i] === right[j]) {
        i += 1
        j += 1
        continue
      }
      if (dp[i + 1][j] >= dp[i][j + 1]) {
        removed.push({ line: start + i + 1, text: redactText(left[i], 240) })
        i += 1
      } else {
        added.push({ line: start + j + 1, text: redactText(right[j], 240) })
        j += 1
      }
    }
    while (i < rows) {
      removed.push({ line: start + i + 1, text: redactText(left[i], 240) })
      i += 1
    }
    while (j < columns) {
      added.push({ line: start + j + 1, text: redactText(right[j], 240) })
      j += 1
    }
    return { changed: true, added: added.slice(0, 200), removed: removed.slice(0, 200), truncated: added.length > 200 || removed.length > 200 }
  }

  /**
   * Current host configuration as a detached read-only snapshot. Used by the
   * import preview and as the "before" picture saved with an apply.
   * @param {{ withDocuments: boolean, withTools: boolean }} options
   */
  async function currentSnapshot(options) {
    const roster = await presetRoster()
    const agents = await liveAgents()
    const records = await sessionRecords()
    const compositions = await compositionInventory()
    const models = { default: defaultModel() }
    const presets = []
    if (roster.available === true) {
      const ids = roster.rows.map((row) => text(row.id)).filter((id) => id.length > 0)
      const documents = new Map()
      if (options.withDocuments) {
        for (const id of ids) documents.set(id, await presetDocument(id))
      }
      const toolCounts = options.withTools ? await toolsForPresets(ids.slice(0, 24)) : null
      for (const row of roster.rows.slice(0, MAX_LIST_ITEMS)) {
        const id = text(row.id)
        if (id.length === 0) continue
        presets.push(presetItemBase(row, {
          composition: compositionBlock(compositions.available === true ? compositions.byId.get(id) : compositions),
          ...(options.withDocuments ? { document: documents.get(id) ?? unavailable('未读取预设文档') } : {}),
          ...(toolCounts !== null && toolCounts.available === true ? { tools: toolCounts.results.get(id) ?? unavailable('未读取该预设的工具') } : {}),
        }))
      }
    }
    return {
      presetsAvailable: roster.available === true,
      ...(roster.available === true ? {} : { presetsReason: roster.reason }),
      presets,
      agentsAvailable: agents.available === true,
      agents: agents.available === true ? agents.items.map((agent) => ({ id: String(agent.id) })).slice(0, MAX_LIST_ITEMS) : [],
      models,
      sessions: records.available === true ? sessionsByPreset(records.records) : null,
    }
  }

  /** @param {any} snapshot */
  function shrinkSnapshot(snapshot) {
    let serialized
    try {
      serialized = JSON.stringify(snapshot)
    } catch {
      return { available: false, reason: '导入前快照无法 JSON 序列化' }
    }
    if (Buffer.byteLength(serialized, 'utf8') <= MAX_SNAPSHOT_BYTES) {
      return { available: true, truncated: false, data: snapshot }
    }
    return {
      available: true,
      truncated: true,
      bytes: Buffer.byteLength(serialized, 'utf8'),
      note: '导入前快照超过 128 KiB，已省略预设文档正文，仅保留元数据',
      data: {
        presetsAvailable: snapshot.presetsAvailable,
        ...(snapshot.presetsAvailable ? {} : { presetsReason: snapshot.presetsReason }),
        presets: snapshot.presets.map((preset) => ({
          id: preset.id,
          name: preset.name,
          description: preset.description,
          order: preset.order,
          isDefault: preset.isDefault,
          broken: preset.broken,
        })),
        agentsAvailable: snapshot.agentsAvailable,
        agents: snapshot.agents,
        models: snapshot.models,
      },
    }
  }

  /**
   * Host-config writeability. This is the single place that encodes "no safe
   * public write path" so the UI can label BLOCKED without faking success.
   */
  function writeability() {
    return {
      hostPresets: {
        available: false,
        code: 'not_supported',
        reason: '宿主预设是 Loader 结构性配置（plugins 组合行），不是可写的 volatile settings 字段；configEditor.edit() 会热重载并重写结构性 YAML，且无法无损往返 !!js 表达式。本插件不写宿主预设。',
        hint: '请在 profile 的 cordis.patch.yml 中手工维护预设；本页只做差异预览',
      },
      hostModels: {
        available: false,
        code: 'not_applied',
        reason: '宿主提供 agentDefaultModel.saveSelection() 公开写入路径，但本插件的导入应用（v1）只写自有 state，不改宿主默认模型。',
        hint: '需要修改默认模型请使用宿主的模型设置页',
      },
      hostAgents: {
        available: false,
        code: 'not_supported',
        reason: 'Agent 是运行时对象（agents.list/get），不是配置文档；导入不会创建或修改 Agent。',
      },
    }
  }

  /** @param {unknown} context */
  function requireAuthenticated(context) {
    const perm = context !== null && typeof context === 'object' ? context.perm : undefined
    if (perm === null || typeof perm !== 'object' || perm.authenticated !== true) {
      throw errors.forbidden('写入插件 state 需要已认证的请求（回环 Web UI 满足）')
    }
  }

  // -------------------------------------------------------------------------
  // Module
  // -------------------------------------------------------------------------

  return {
    id: 'meta',
    title: 'nav.meta',
    order: 50,
    requires: ['agents', 'agentPresets'],
    probe: () => {
      const agents = service('agents')
      const presets = service('agentPresets')
      const query = service('sessionQuery')
      if (agents === undefined && presets === undefined) {
        return { state: 'BLOCKED', detail: '宿主未提供 agents 与 agentPresets 服务' }
      }
      const missing = []
      if (agents === undefined || typeof agents.list !== 'function') missing.push('agents.list')
      if (presets === undefined || typeof presets.list !== 'function') missing.push('agentPresets.list')
      if (query === undefined || typeof query.listSessions !== 'function') missing.push('sessionQuery.listSessions')
      return missing.length === 0
        ? { state: 'FULL', detail: '' }
        : { state: 'PARTIAL', detail: `缺少能力：${missing.join(', ')}（相关区块显示不可用原因）` }
    },
    methods: {
      /** Live Agents with name/preset/model/status/session count/tool count/AGENTS.md state. */
      'meta.agents': async (rawParams) => {
        const params = util.paramsObject(rawParams)
        const wantedId = params.agentId === undefined || params.agentId === null ? null : util.strParam(params, 'agentId', { max: MAX_NAME })
        const agents = await liveAgents()
        const records = await sessionRecords()
        const cwdById = new Map()
        if (records.available === true && Array.isArray(records.records)) {
          for (const record of records.records) {
            const id = record?.header?.id
            if (id === undefined || id === null) continue
            const cwd = record?.header?.cwd
            cwdById.set(String(id), typeof cwd === 'string' ? cwd : null)
          }
        }
        const home = dshHome()
        const defaultSelection = defaultModel()
        const selected = agents.available === true
          ? (wantedId === null ? agents.items : agents.items.filter((agent) => String(agent.id) === wantedId))
          : []
        // Warm unique cwds concurrently; instructionChain dedups in-flight and caches for 10s.
        const distinctCwds = [...new Set(selected.map((agent) => cwdById.get(String(agent.id))).filter((cwd) => typeof cwd === 'string' && cwd.length > 0))]
        const ids = selected.map((agent) => String(agent.id))
        const withBudget = (promise, ms, fallback) => {
          let timer = null
          return Promise.race([
            promise,
            new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.() }),
          ]).finally(() => { if (timer !== null) clearTimeout(timer) })
        }
        const chainTimeout = unavailable('指令链读取超时', '可在 AGENTS.md 页面单独刷新查看')
        const [chain, ...rest] = await Promise.all([
          withBudget(instructionChain(null), 10_000, chainTimeout),
          ...distinctCwds.map((cwd) => withBudget(instructionChain(cwd), 10_000, chainTimeout)),
          withBudget(titlesFor(ids), 12_000, new Map()),
        ])
        const titleMap = rest[rest.length - 1] instanceof Map ? rest[rest.length - 1] : new Map()
        const cwdChains = rest.slice(0, distinctCwds.length)
        const chainsByCwd = new Map(distinctCwds.map((cwd, index) => [cwd, cwdChains[index]]))
        const chainFor = (cwd) => {
          if (typeof cwd !== 'string' || cwd.length === 0 || cwd === chain.cwd) return chain
          return chainsByCwd.get(cwd) ?? chain
        }
        const items = await Promise.all(selected.map(async (agent) => {
          const id = String(agent.id)
          const preset = presetOfAgent(agent)
          const cwd = cwdById.get(id) ?? null
          const title = titleMap.get(id) ?? unavailable('宿主未提供会话标题')
          const chainValue = chainFor(cwd)
          return {
            id,
            status: typeof agent.status === 'string' ? agent.status : null,
            name: title,
            preset,
            model: modelOfAgent(agent),
            toolCount: toolCountOf(agent),
            cwd,
            sessions: preset.available === true && records.available === true
              ? (() => {
                const value = sessionsByPreset(records.records).counts.get(preset.value) ?? 0
                return { available: true, value, basis: '与 Agent 预设相同的会话数（header.agentPreset）' }
              })()
              : unavailable(records.available === true ? '该 Agent 未绑定预设，无法按预设统计会话' : '宿主未提供 sessionQuery'),
            agentsMd: agentsMdForAgent(chainValue, cwd, home, id),
          }
        }))
        const md = agentsMdBlock(chain)
        const anyAvailable = agents.available === true || records.available === true || chain.available === true || defaultSelection.available === true
        if (!anyAvailable) {
          return {
            available: false,
            reason: '宿主未提供 agents / agentPresets / sessionQuery 中任何可用服务',
            generatedAt: new Date().toISOString(),
          }
        }
        const notes = []
        if (agents.available === true && wantedId !== null && items.length === 0) notes.push(`没有 id 为 ${wantedId} 的活跃 Agent`)
        if (agents.available === true && agents.items.length === 0) notes.push('当前没有活跃 Agent（会话可能都已结束）')
        notes.push('Agent 列表只含宿主运行时注册的活跃 Agent；历史会话请在"会话"页查看')
        return {
          available: true,
          generatedAt: new Date().toISOString(),
          agents: agents.available === true
            ? { available: true, items, total: wantedId === null ? agents.items.length : items.length }
            : unavailable(agents.reason, agents.hint),
          agentsMd: md,
          models: { default: defaultSelection },
          sessions: records.available === true
            ? {
              available: true,
              total: records.records.length,
              byPreset: [...sessionsByPreset(records.records).counts.entries()].map(([preset, count]) => ({ preset, count })),
            }
            : unavailable(records.reason, records.hint),
          notes,
        }
      },

      /** Preset roster: name/source/model/visible tool count + default marker. */
      'meta.presets': async () => {
        const roster = await presetRoster()
        if (roster.available !== true) {
          return { available: false, reason: roster.reason, hint: roster.hint, generatedAt: new Date().toISOString() }
        }
        const records = await sessionRecords()
        const agents = await liveAgents()
        const compositions = await compositionInventory()
        const counts = records.available === true ? sessionsByPreset(records.records) : null
        const modelsByPreset = new Map()
        if (agents.available === true) {
          for (const agent of agents.items) {
            const preset = presetOfAgent(agent)
            if (preset.available !== true || modelsByPreset.has(preset.value)) continue
            const model = modelOfAgent(agent)
            if (model.available === true) modelsByPreset.set(preset.value, { ...model, basis: `${model.basis}（来自使用该预设的活跃 Agent）` })
          }
        }
        const ids = roster.rows.map((row) => text(row.id)).filter((id) => id.length > 0)
        const toolCounts = await toolsForPresets(ids.slice(0, 24))
        const listed = entries(roster.rows, MAX_LIST_ITEMS)
        const items = listed.items.map((row) => {
          const id = text(row.id)
          return presetItemBase(row, {
            composition: compositionBlock(compositions.available === true ? compositions.byId.get(id) : compositions),
            model: modelForPreset(modelsByPreset, id),
            tools: toolCounts.available === true ? (toolCounts.results.get(id) ?? unavailable('未读取该预设的可见工具')) : unavailable(toolCounts.reason),
            sessions: sessionCountBlock(counts, id, records.available === true),
          })
        })
        const notes = []
        if (compositions.available !== true) notes.push(`预设构成不可用：${compositions.reason}`)
        if (toolCounts.available !== true) notes.push(`预设可见工具数不可用：${toolCounts.reason}`)
        if (ids.length > 24) notes.push(`仅读取前 24 个预设的可见工具数（共 ${ids.length} 个）`)
        return {
          available: true,
          generatedAt: new Date().toISOString(),
          source: roster.source,
          defaultPresetId: (roster.rows.find((row) => row.isDefault === true)?.id) ?? null,
          items,
          total: listed.total,
          truncated: listed.truncated,
          notes,
        }
      },

      /** One preset: metadata, composition rows, redacted document YAML, tools, model. */
      'meta.preset': async (rawParams) => {
        const params = util.paramsObject(rawParams)
        const presetId = util.strParam(params, 'presetId', { max: MAX_NAME })
        const roster = await presetRoster()
        const records = await sessionRecords()
        const agents = await liveAgents()
        const compositions = await compositionInventory()
        const document = await presetDocument(presetId)
        const row = roster.available === true ? roster.rows.find((candidate) => text(candidate.id) === presetId) : undefined
        if (row === undefined && document.available !== true && document.notFound === true) {
          throw errors.notFound(`预设不存在：${presetId}`)
        }
        if (row === undefined && roster.available !== true) {
          return { available: false, reason: roster.reason, hint: roster.hint, presetId }
        }
        const counts = records.available === true ? sessionsByPreset(records.records) : null
        const modelsByPreset = new Map()
        if (agents.available === true) {
          for (const agent of agents.items) {
            const preset = presetOfAgent(agent)
            if (preset.available !== true || modelsByPreset.has(preset.value)) continue
            const model = modelOfAgent(agent)
            if (model.available === true) modelsByPreset.set(preset.value, model)
          }
        }
        const toolCounts = await toolsForPresets([presetId])
        const base = row === undefined
          ? {
            id: presetId,
            name: document.available === true && document.name.length > 0 ? document.name : null,
            description: document.available === true && document.description.length > 0 ? document.description : null,
            order: null,
            isDefault: false,
            broken: null,
          }
          : presetItemBase(row, {})
        return {
          available: true,
          generatedAt: new Date().toISOString(),
          preset: {
            ...base,
            composition: compositionBlock(compositions.available === true ? compositions.byId.get(presetId) : compositions),
            model: modelForPreset(modelsByPreset, presetId),
            tools: toolCounts.available === true ? (toolCounts.results.get(presetId) ?? unavailable('未读取该预设的可见工具')) : unavailable(toolCounts.reason),
            sessions: sessionCountBlock(counts, presetId, records.available === true),
          },
          document,
          notes: [
            '预设文档为宿主组合行 YAML 原文（敏感行已遮蔽）；本页只读，不写宿主配置',
          ],
        }
      },

      /** Redacted configuration export: presets, agents, models. No secrets, no session bodies. */
      'meta.export': async () => {
        const snapshot = await currentSnapshot({ withDocuments: true, withTools: true })
        const chain = await instructionChain()
        const agents = await liveAgents()
        const modelsByPreset = new Map()
        if (agents.available === true) {
          for (const agent of agents.items) {
            const preset = presetOfAgent(agent)
            if (preset.available !== true || modelsByPreset.has(preset.value)) continue
            const model = modelOfAgent(agent)
            if (model.available === true) modelsByPreset.set(preset.value, model.value)
          }
        }
        const agentItems = agents.available === true
          ? agents.items.slice(0, MAX_LIST_ITEMS).map((agent) => {
            const id = String(agent.id)
            const preset = presetOfAgent(agent)
            const model = modelOfAgent(agent)
            const toolCount = toolCountOf(agent)
            return sanitize({
              id,
              preset: preset.available === true ? preset.value : null,
              presetUnavailable: preset.available === true ? undefined : preset.reason,
              status: typeof agent.status === 'string' ? agent.status : null,
              model: model.available === true ? model.value : null,
              toolCount: toolCount.available === true ? toolCount.value : null,
            })
          })
          : []
        const presets = snapshot.presets.map((preset) => sanitize({
          id: preset.id,
          name: preset.name,
          description: preset.description,
          order: preset.order,
          isDefault: preset.isDefault,
          broken: preset.broken,
          source: preset.composition?.available === true ? preset.composition.rows.map((row) => ({ module: row.moduleName, enabled: row.enabled })) : null,
          tools: preset.tools?.available === true ? { visible: preset.tools.visible, conditional: preset.tools.conditional } : null,
          model: modelsByPreset.get(preset.id) ?? null,
          document: preset.document?.available === true
            ? { content: preset.document.content, bytes: preset.document.bytes, truncated: preset.document.truncated }
            : null,
        }))
        let document = {
          schemaVersion: EXPORT_SCHEMA_VERSION,
          kind: EXPORT_KIND,
          exportedAt: new Date().toISOString(),
          host: {
            plugin: 'dsh-agent-control-center',
            pluginVersion: core.version,
            node: process.version,
            platform: `${process.platform}/${process.arch}`,
          },
          presets,
          agents: agentItems,
          models: {
            ...(snapshot.models.default.available === true ? { default: snapshot.models.default.value } : {}),
            defaultUnavailable: snapshot.models.default.available === true ? undefined : snapshot.models.default.reason,
            byPreset: [...modelsByPreset.entries()].map(([preset, model]) => ({ preset, ...model })),
          },
          agentsMd: {
            available: chain.available === true,
            ...(chain.available === true
              ? { fileCount: (chain.files ?? []).length, present: (chain.files ?? []).some((file) => file.exists === true) }
              : { reason: chain.reason }),
          },
          availability: {
            presets: snapshot.presetsAvailable === true ? { available: true } : { available: false, reason: snapshot.presetsReason },
            agents: agents.available === true ? { available: true } : unavailable(agents.reason, agents.hint),
            models: snapshot.models.default.available === true ? { available: true } : unavailable(snapshot.models.default.reason),
          },
          redaction: {
            applied: true,
            rules: [
              'secret 命名的字段值替换为 [redacted]',
              '文本中 token 形态的字符串替换为 [redacted]',
              '预设文档按 YAML 行遮蔽敏感赋值',
              '不导出会话正文、标题、会话工作目录与凭据',
            ],
          },
          warnings: [],
        }
        if (snapshot.presetsAvailable !== true) document.warnings.push(`预设不可用：${snapshot.presetsReason}`)
        if (agents.available !== true) document.warnings.push(`Agent 列表不可用：${agents.reason}`)
        if (snapshot.models.default.available !== true) document.warnings.push(`默认模型不可用：${snapshot.models.default.reason}`)
        if (chain.available !== true) document.warnings.push(`AGENTS.md 状态不可用：${chain.reason}`)
        // Keep the response inside the 2 MiB contract by dropping the heaviest
        // optional block (composition source) before dropping documents.
        let serialized = JSON.stringify(document)
        if (Buffer.byteLength(serialized, 'utf8') > 1_500_000) {
          document = {
            ...document,
            truncated: true,
            truncationReason: '导出内容超过 1.5 MiB：已省略预设文档正文',
            presets: document.presets.map((preset) => ({ ...preset, document: null })),
          }
          serialized = JSON.stringify(document)
        }
        if (Buffer.byteLength(serialized, 'utf8') > 1_950_000) {
          document = {
            ...document,
            truncated: true,
            truncationReason: '导出内容仍超过 1.95 MiB：已省略预设来源与按预设模型明细',
            presets: document.presets.map((preset) => ({ ...preset, source: null, model: null })),
            models: { ...document.models, byPreset: [] },
          }
        }
        return document
      },

      /** Dry-run import: field-level diff plus the writeability verdict. */
      'meta.importPreview': async (rawParams) => {
        const params = util.paramsObject(rawParams)
        const parsed = parseImportDocument(params.document)
        const snapshot = await currentSnapshot({ withDocuments: true, withTools: false })
        const currentPresets = new Map(snapshot.presets.map((preset) => [preset.id, preset]))
        const targetPresets = parsed.presets

        const added = []
        const removed = []
        const modified = []
        for (const target of targetPresets) {
          const current = currentPresets.get(target.id)
          if (current === undefined) {
            added.push({ id: target.id, name: target.name, description: target.description })
            continue
          }
          const fields = presetFieldDiff(target, current)
          let composition = null
          const currentContent = current.document?.available === true ? current.document.content : ''
          if (target.content !== null && target.content !== currentContent) {
            composition = diffLines(currentContent, target.content)
          }
          if (fields.length > 0 || (composition !== null && composition.changed)) {
            modified.push({ id: target.id, fields, composition })
          }
        }
        for (const preset of snapshot.presets) {
          if (!targetPresets.some((target) => target.id === preset.id)) {
            removed.push({ id: preset.id, name: preset.name, description: preset.description })
          }
        }

        const currentAgentIds = new Set(snapshot.agents.map((agent) => agent.id))
        const targetAgentIds = new Set(parsed.agents.map((agent) => agent.id))
        const agentsChanged = {
          added: [...targetAgentIds].filter((id) => !currentAgentIds.has(id)).slice(0, MAX_LIST_ITEMS),
          removed: [...currentAgentIds].filter((id) => !targetAgentIds.has(id)).slice(0, MAX_LIST_ITEMS),
          note: 'Agent 差异仅供预览：Agent 是运行时对象，导入不会创建/修改它们',
          writeability: { available: false, code: 'not_supported', reason: 'Agent 是运行时对象（agents.list/get），不是配置文档' },
        }

        const currentModel = snapshot.models.default.available === true ? snapshot.models.default.value : null
        const modelFields = []
        for (const field of ['provider', 'model', 'reasoningEffort']) {
          const before = currentModel === null ? null : currentModel[field] ?? null
          const after = parsed.models === null ? null : parsed.models[field] ?? null
          modelFields.push({ field, current: before, target: after, changed: before !== after })
        }
        const modelsChanged = modelFields.some((field) => field.changed)

        const writeabilityBlock = writeability()
        return {
          available: true,
          generatedAt: new Date().toISOString(),
          documentSummary: {
            schemaVersion: parsed.document.schemaVersion,
            kind: parsed.kind,
            exportedAt: parsed.exportedAt,
            bytes: parsed.size,
            presetCount: targetPresets.length,
            agentCount: parsed.agents.length,
            hasModels: parsed.models !== null,
          },
          diff: {
            presets: {
              added,
              removed,
              modified,
              unchanged: [...currentPresets.keys()].filter((id) => targetPresets.some((target) => target.id === id)).length - modified.length,
              total: targetPresets.length,
            },
            agents: agentsChanged,
            models: { changed: modelsChanged, fields: modelFields },
          },
          writeability: {
            pluginState: {
              available: true,
              target: '本插件自有 state（导入快照 + state.json meta.lastImport）',
              basis: 'core.storage（插件根目录下 meta/imports/*.json）',
            },
            ...writeabilityBlock,
          },
          applySupported: { pluginState: true, hostConfig: false },
          notes: [
            '导入应用只写本插件自有 state；宿主预设/模型/Agent 配置不会被修改（上方逐项标注原因）',
            '预览为只读操作，取消后磁盘无变化',
          ],
        }
      },

      /** Apply an import: writes a plugin-owned snapshot only; host config stays untouched. */
      'meta.importApply': async (rawParams, context) => {
        requireAuthenticated(context)
        const params = util.paramsObject(rawParams)
        if (util.boolParam(params, 'confirm', false) !== true) {
          throw errors.badRequest('导入应用需要 confirm=true：会写入本插件自有 state（导入快照）')
        }
        const parsed = parseImportDocument(params.document)
        // The snapshot path is derived from the plugin-owned storage root and a
        // generated id; no request value is ever used as a path component.
        const appliedAt = util.nowIso()
        const serializedDocument = JSON.stringify(parsed.document)
        const hash = util.sha256Hex(serializedDocument)
        const snapshotId = `${appliedAt.replace(/[:.]/g, '-')}-${hash.slice(0, 10)}`
        const directory = path.join(storage.root, 'meta', 'imports')
        const fileName = `${snapshotId}.json`
        const filePath = path.join(directory, fileName)
        const before = await currentSnapshot({ withDocuments: true, withTools: false }).catch((error) => ({
          available: false,
          reason: redactText(error?.message ?? error, 200),
        }))
        const record = {
          version: 1,
          snapshotId,
          appliedAt,
          schemaVersion: EXPORT_SCHEMA_VERSION,
          documentHash: hash,
          documentBytes: Buffer.byteLength(serializedDocument, 'utf8'),
          hostConfigWritten: false,
          document: Buffer.byteLength(serializedDocument, 'utf8') > MAX_SNAPSHOT_BYTES
            ? { truncated: true, bytes: Buffer.byteLength(serializedDocument, 'utf8') }
            : sanitize(parsed.document),
          before: 'available' in before ? before : shrinkSnapshot(before),
          writeability: writeability(),
        }
        await ensureDir(directory)
        await writeJsonAtomic(filePath, record)
        await storage.updateState((draft) => {
          const meta = isPlainObject(draft.meta) ? draft.meta : {}
          draft.meta = {
            ...meta,
            lastImport: {
              at: appliedAt,
              snapshot: fileName,
              hash,
              documentBytes: record.documentBytes,
              presets: parsed.presets.length,
              agents: parsed.agents.length,
              note: 'host config untouched',
            },
          }
          return draft
        })
        await storage.audit({
          op: 'meta.import',
          target: `meta/imports/${fileName}`,
          result: 'plugin-state-only',
          detail: `schemaVersion=${EXPORT_SCHEMA_VERSION}; presets=${parsed.presets.length}; host config untouched`,
        })
        return {
          available: true,
          appliedAt,
          pluginState: {
            available: true,
            snapshotId,
            path: filePath,
            hash,
            documentBytes: record.documentBytes,
            truncated: record.document.truncated === true,
          },
          hostConfig: writeability().hostPresets,
          models: writeability().hostModels,
          agents: writeability().hostAgents,
          rollback: {
            available: false,
            reason: '本次没有修改宿主配置，无需回滚；导入前快照已随本次记录保存，供审计与后续能力使用',
            beforeSnapshot: record.before?.truncated === true ? '已保存（截断元数据）' : '已保存',
          },
          notes: ['宿主配置未修改：本插件只写自有 state（导入快照）'],
        }
      },

      /** Compact counts for the overview/diagnostics pages. */
      'meta.summary': async () => {
        const roster = await presetRoster()
        const agents = await liveAgents()
        const records = await sessionRecords()
        const selection = defaultModel()
        const running = agents.available === true ? agents.items.filter((agent) => agent.status === 'running').length : null
        const broken = roster.available === true ? roster.rows.filter((row) => text(row.broken).length > 0).length : null
        return {
          available: true,
          generatedAt: new Date().toISOString(),
          agents: agents.available === true
            ? { available: true, live: agents.items.length, running, idle: running === null ? null : agents.items.length - running }
            : unavailable(agents.reason, agents.hint),
          presets: roster.available === true
            ? {
              available: true,
              total: roster.rows.length,
              broken,
              defaultId: (roster.rows.find((row) => row.isDefault === true)?.id) ?? null,
              source: roster.source,
            }
            : unavailable(roster.reason, roster.hint),
          models: selection,
          sessions: records.available === true
            ? { available: true, total: records.records.length }
            : unavailable(records.reason, records.hint),
          agentsMd: { checked: false, reason: '总览不读取 AGENTS.md 指令链；打开 Agent 页时按需加载' },
          export: { available: true },
          import: { hostWrite: writeability().hostPresets },
        }
      },
    },
  }
}

/**
 * Cap a list and report truncation.
 * @template T
 * @param {readonly T[]} rows
 * @param {number} limit
 */
function entries(rows, limit) {
  const total = rows.length
  return { items: rows.slice(0, limit), truncated: total > limit, total }
}
