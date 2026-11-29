/**
 * Capability table. Every module reads this table instead of assuming a host
 * service exists; a missing service degrades the module, it never fails the
 * plugin (PROMPT-FINAL §7.1).
 * @module dsh-agent-control-center/core/caps
 */

/** Service name → the methods this plugin actually uses. */
const REQUIRED = Object.freeze({
  fs: ['readText', 'writeText', 'stat', 'listDir', 'resolve'],
  sessionQuery: ['listSessions', 'readSession', 'listEvents', 'readSurface', 'traceSession'],
  sessionPersistence: ['list', 'stat'],
  sessionProjections: ['snapshot'],
  workspaceRegistry: ['list', 'archiveSession', 'unarchiveSession'],
  workspaceController: ['archiveSession', 'unarchiveSession'],
  workspaceFiles: ['read', 'stat', 'list'],
  // Host 0.2.3 replaced `definitions()` / `schemas()` with `getAll()` / `get()`.
  // `tools` counts as present when either API family is complete (see ALTERNATES).
  tools: ['getAll', 'get'],
  settings: ['describe'],
  credentials: ['listRecords'],
  configEditor: ['entries'],
  agentPresets: ['list'],
  agents: ['list', 'get'],
  tokenMeter: ['measure'],
  workingDirectory: ['get'],
  pluginManager: ['listPlugins', 'listBundles'],
  storage: ['form'],
  webServer: ['register'],
  connection: ['admit'], // 0.2.3 replaced `requestRejection()`; see ALTERNATES
  commands: ['list'],
  systemPrompt: [],
})

/**
 * Alternative method families for one capability. A capability is present when
 * any family is fully available, so a host that renamed its API is still read.
 * The legacy 0.2.x tools surface (`definitions` + `schemas`) and the 0.2.3 one
 * (`getAll` + `get`) are both accepted; `methods` reports whichever matched.
 * @type {Record<string, readonly (readonly string[])[]>}
 */
const ALTERNATES = Object.freeze({
  tools: Object.freeze([['getAll', 'get'], ['definitions', 'schemas']]),
  connection: Object.freeze([['admit'], ['requestRejection']]),
})

/**
 * @param {{ ctx: { get(name: string): unknown }, log?: (message: string) => void }} options
 */
export function createCaps(options) {
  const ctx = options.ctx
  const log = options.log ?? (() => {})
  /** @type {Map<string, { present: boolean, methods: string[], detail: string }>} */
  const cache = new Map()

  /** @param {string} name @returns {unknown} */
  function read(name) {
    try {
      return ctx.get(name)
    } catch {
      return undefined
    }
  }

  /** @param {string} name */
  function probe(name) {
    const known = REQUIRED[name]
    if (known === undefined) return { present: false, methods: [], detail: '未知能力' }
    const service = read(name)
    if (service === undefined || service === null) return { present: false, methods: [], detail: '宿主未提供该服务' }
    if (known.length === 0) return { present: true, methods: [], detail: '' }
    const table = /** @type {Record<string, unknown>} */ (service)
    const has = (/** @type {string} */ method) => typeof table[method] === 'function'
    const alternates = ALTERNATES[name]
    if (alternates !== undefined) {
      // One whole family must be there; a half-renamed host counts as absent.
      const family = alternates.find((candidate) => candidate.every(has)) ?? null
      if (family === null) {
        return { present: false, methods: [], detail: `缺少方法族：${alternates.map((candidate) => candidate.join(' + ')).join(' 或 ')}` }
      }
      return { present: true, methods: [...family], detail: '' }
    }
    const methods = known.filter(has)
    const missing = known.filter((method) => !methods.includes(method))
    return {
      present: methods.length > 0,
      methods,
      detail: missing.length === 0 ? '' : `缺少方法：${missing.join(', ')}`,
    }
  }

  return {
    /** @param {string} name */
    get(name) {
      const cached = cache.get(name)
      // A negative answer is never cached: rows activate in boot order, so the
      // service may simply not be mounted yet. Positives are stable.
      if (cached !== undefined && cached.present) return cached
      const value = probe(name)
      if (value.present) cache.set(name, value)
      else if (cached === undefined) log(`capability missing: ${name}${value.detail.length > 0 ? ` (${value.detail})` : ''}`)
      return value
    },
    /** @returns {Record<string, { present: boolean, methods: string[] }>} */
    snapshot() {
      const out = {}
      for (const name of Object.keys(REQUIRED)) {
        const value = this.get(name)
        out[name] = { present: value.present, methods: value.methods, detail: value.detail }
      }
      return out
    },
    /** @returns {string[]} names of absent capabilities */
    missing() {
      return Object.keys(REQUIRED).filter((name) => !this.get(name).present)
    },
    invalidate() {
      cache.clear()
    },
  }
}
