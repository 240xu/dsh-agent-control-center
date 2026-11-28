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
  tools: ['definitions', 'schemas'],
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
  connection: ['requestRejection'],
  commands: ['list'],
  systemPrompt: [],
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
    const methods = []
    for (const method of known) {
      const value = /** @type {Record<string, unknown>} */ (service)[method]
      if (typeof value === 'function') methods.push(method)
    }
    if (known.length === 0) return { present: true, methods: [], detail: '' }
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
