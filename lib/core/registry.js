/**
 * Module registry. Each feature module contributes namespaced methods; a
 * module that fails to import or initialise is marked BLOCKED and loses only
 * its own methods (PROMPT-FINAL §7.3, §7.5). Modules are discovered by a
 * manifest of dynamic importers so a missing module file degrades that module
 * instead of breaking the whole plugin.
 * @module dsh-agent-control-center/core/registry
 */
import { notFound, unsupported } from './errors.js'

/**
 * @param {{
 *   core: Record<string, any>,
 *   log: (message: string) => void,
 * }} options
 */
export function createRegistry(options) {
  const core = options.core
  const log = options.log
  /** @type {Array<Record<string, any>>} */
  const records = []
  /** @type {Map<string, { record: Record<string, any>, fn: Function }>} */
  const methods = new Map()
  /** @type {Promise<void>} */
  let ready = Promise.resolve()

  /** @returns {Record<string, any>} */
  function placeholderRecord(id) {
    return {
      id,
      titleKey: `nav.${id}`,
      order: 100,
      requires: [],
      methods: [],
      state: 'UNKNOWN',
      detail: '模块尚未加载',
      module: undefined,
    }
  }

  /** @param {string} id @returns {Record<string, any>} */
  function recordOf(id) {
    let record = records.find((candidate) => candidate.id === id)
    if (record === undefined) {
      record = placeholderRecord(id)
      records.push(record)
    }
    return record
  }

  /** @param {Record<string, any>} module @returns {Record<string, any>} */
  function attach(module) {
    const record = recordOf(module.id)
    record.module = module
    record.titleKey = typeof module.title === 'string' ? module.title : `nav.${module.id}`
    record.order = typeof module.order === 'number' ? module.order : 100
    record.requires = Array.isArray(module.requires) ? module.requires : []
    record.methods = []
    record.state = 'UNKNOWN'
    record.detail = ''
    record.probe = undefined
    /** Set when init/probe threw: a broken module must stay blocked across refreshes. */
    record.blockedBy = undefined
    const definitions = module.methods ?? {}
    for (const [name, fn] of Object.entries(definitions)) {
      if (typeof fn !== 'function') {
        log(`module ${module.id}: method ${name} is not a function`)
        continue
      }
      if (!name.startsWith(`${module.id}.`)) {
        record.state = 'BLOCKED'
        record.detail = `方法 ${name} 未按模块前缀命名`
        log(`module ${module.id}: method ${name} must be namespaced as ${module.id}.<action>`)
        continue
      }
      const existing = methods.get(name)
      if (existing !== undefined) {
        record.state = 'BLOCKED'
        record.detail = `方法名冲突：${name}`
        log(`module ${module.id}: duplicate method ${name}`)
        continue
      }
      methods.set(name, { record, fn: /** @type {Function} */ (fn) })
      record.methods.push(name)
    }
    records.sort((left, right) => left.order - right.order)
    return record
  }

  async function initialise() {
    for (const record of records) {
      if (record.state === 'BLOCKED' || record.module === undefined) {
        if (record.module === undefined && record.state !== 'BLOCKED') {
          record.state = 'BLOCKED'
          record.detail = '模块文件缺失或导入失败'
        }
        continue
      }
      try {
        if (typeof record.module.init === 'function') await record.module.init()
        const missing = record.requires.filter((name) => !core.caps.get(name).present)
        let probe = {}
        if (typeof record.module.probe === 'function') {
          const value = await record.module.probe()
          if (value !== null && typeof value === 'object') probe = value
        }
        record.probe = probe
        record.missing = missing
        record.state = typeof probe.state === 'string' ? probe.state : missing.length === 0 ? 'FULL' : 'PARTIAL'
        if (record.state === 'FULL' && missing.length > 0) record.state = 'PARTIAL'
        record.detail =
          typeof probe.detail === 'string'
            ? probe.detail
            : missing.length === 0
              ? ''
              : `缺少能力：${missing.join(', ')}`
      } catch (error) {
        record.state = 'BLOCKED'
        record.blockedBy = 'init'
        record.detail = String(error?.message ?? error).slice(0, 240)
        log(`module ${record.id} blocked: ${record.detail}`)
      }
    }
    log(`modules: ${records.map((record) => `${record.id}=${record.state}`).join(' ')}`)
  }

  return {
    /**
     * Load every manifest entry, then initialise in dependency-free order.
     * @param {ReadonlyArray<{ id: string, load: () => Promise<{ default?: Function }> }>} manifest
     */
    begin(manifest) {
      for (const entry of manifest) recordOf(entry.id)
      ready = (async () => {
        for (const entry of manifest) {
          try {
            const namespace = await entry.load()
            const factory = namespace?.default
            if (typeof factory !== 'function') {
              const record = recordOf(entry.id)
              record.state = 'BLOCKED'
              record.detail = '模块未导出 createModule'
              continue
            }
            attach(factory(core))
          } catch (error) {
            const record = recordOf(entry.id)
            record.state = 'BLOCKED'
            record.detail = `导入失败：${String(error?.message ?? error).slice(0, 200)}`
            log(`module ${entry.id} import failed: ${String(error?.message ?? error)}`)
          }
        }
        await initialise()
      })().catch((error) => {
        log(`module initialisation failed: ${String(error?.message ?? error)}`)
      })
    },
    /** @returns {Promise<void>} */
    whenReady() {
      return ready
    },
    /**
     * @param {string} method
     * @param {Record<string, unknown>} params
     * @param {object} context
     * @returns {Promise<unknown>}
     */
    async dispatch(method, params, context) {
      await ready
      const entry = methods.get(method)
      if (entry === undefined) throw notFound(`未知方法：${method}`)
      if (entry.record.state === 'BLOCKED') {
        throw unsupported(`模块「${entry.record.id}」当前不可用`, { hint: entry.record.detail })
      }
      return entry.fn(params, context)
    },
    /**
     * Recompute capability-driven states against the current capability table.
     * Boot order means a row may activate before the services it uses; a state
     * computed too early must not stick.
     */
    async refresh() {
      // Never block a poll on activation: a module that has not finished init has
      // no trustworthy answer, and the caller must still get a response.
      for (const record of records) {
        if (record.module === undefined) continue
        // Re-probe: a module that reported BLOCKED at activation because a
        // service was not mounted yet must recover once the service appears,
        // and a probe that reads live state must not be frozen at boot.
        let probe = record.probe ?? {}
        // Only modules that already reported a probe get re-probed: an
        // in-flight module has no trustworthy answer yet, so refresh derives a
        // requires-only state for it instead of freezing a boot-time verdict.
        if (record.probe !== undefined && typeof record.module.probe === 'function' && record.blockedBy === undefined) {
          try {
            // A module may make probe() async; storing the promise as the verdict
            // would silently downgrade its state, so the refresh is awaited.
            const next = await record.module.probe()
            if (next !== null && typeof next === 'object') probe = next
          } catch (error) {
            log(`module ${record.id} probe failed: ${String(error?.message ?? error)}`)
            record.blockedBy = 'probe'
            record.state = 'BLOCKED'
            record.detail = String(error?.message ?? error).slice(0, 240)
            continue
          }
        }
        if (record.blockedBy !== undefined) {
          // Keep the original verdict and its reason: a refresh observes, it does
          // not repair. Re-running init() would be a lifecycle decision, not a poll.
          record.probe = record.probe ?? probe
          continue
        }
        const missing = record.requires.filter((name) => !core.caps.get(name).present)
        record.probe = probe
        record.missing = missing
        record.state = typeof probe.state === 'string' ? probe.state : missing.length === 0 ? 'FULL' : 'PARTIAL'
        if (record.state === 'FULL' && missing.length > 0) record.state = 'PARTIAL'
        const detail = typeof probe.detail === 'string' ? probe.detail : ''
        if (detail.length > 0) record.detail = detail
        else if (missing.length > 0) record.detail = `缺少能力：${missing.join(', ')}`
        else if (record.detail === '' || record.detail.startsWith('缺少能力：')) record.detail = ''
      }
      return this.list()
    },
    /** @returns {Array<{ id: string, titleKey: string, order: number, state: string, detail: string, methods: string[] }>} */
    list() {
      return records.map((record) => ({
        id: record.id,
        titleKey: record.titleKey,
        order: record.order,
        state: record.state,
        detail: record.detail,
        methods: [...record.methods],
      }))
    },
    /** @param {string} id @returns {Record<string, any> | undefined} */
    get(id) {
      return records.find((record) => record.id === id)
    },
  }
}
