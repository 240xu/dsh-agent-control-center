/**
 * DSH Agent Control Center — Host half.
 *
 * One row, one HTTP channel (`/__agent-control-center`), sixteen feature modules.
 * The row never blocks activation: no host service is a hard dependency, the
 * route mounts only where a Web carrier exists, and every module reports its
 * own FULL/PARTIAL/BLOCKED state through `/health`.
 *
 * @module dsh-agent-control-center
 */
import { createCore, normalizeConfig, REMOVED_FIELDS } from './lib/core/index.js'
import nodeHttp from 'node:http'
import nodeHttps from 'node:https'
import { createHttp } from './lib/core/http.js'
import { createCompatibility } from './lib/core/compat.js'
import { createRegistry } from './lib/core/registry.js'

export const name = 'dsh-agent-control-center'
/** Plugin version, mirrored in package.json. */
export const VERSION = '0.40.0'
/** Browser transport prefix. The client fetches it document-relative. */
export const HTTP_PREFIX = '/__agent-control-center'

/**
 * Explicit write methods: host-owned data (instruction files, session archive,
 * templates applied to disk, diagnostics repairs), external resources
 * (Cloudflare tunnel/DNS via remote.apply), host credentials (OpenDesign login
 * key), and the plugin's own explicit mutations (user templates, snapshot
 * import). A compatibility verdict of readOnly or unknown refuses all of them;
 * read-only inspection and repair entry points stay available.
 */
export const HOST_WRITE_METHODS = Object.freeze([
  'agents.save',
  'agents.restore',
  'sessions.archive',
  'sessions.unarchive',
  'templates.apply',
  'templates.create',
  'templates.update',
  'templates.delete',
  'templates.import',
  'meta.importApply',
  'diagnostics.fix',
  'remote.apply',
  'usage.prices.set',
  'timezone.set',
  'prefs.set',
  'quota.opendesign.start',
  'quota.opendesign.poll',
  'quota.opendesign.signOut',
])
/**
 * Pure read-only gate: refuses every method in HOST_WRITE_METHODS unless the
 * compatibility verdict is ready and explicitly writable.
 * @param {string} method
 * @param {{ status?: string, readOnly?: boolean, level?: string, version?: string }} verdict
 * @param {(message: string, detail: object) => Error} makeForbidden
 */
export function assertWriteAllowed(method, verdict, makeForbidden) {
  if (!HOST_WRITE_METHODS.includes(method)) return
  if (verdict.status === 'ready' && verdict.readOnly !== true) return
  const level = verdict.status === 'ready' ? `${verdict.level} ${String(verdict.version ?? '')}`.trim() : String(verdict.status)
  throw makeForbidden('宿主版本未验证：写操作已按只读模式拒绝', {
    hint: `compatibility=${level}; 插件自有存储与只读页面不受影响，详见 /health 的 compat 字段`,
  })
}

/** No hard service dependency: absence degrades a module, never the row. */
export const inject = []

/**
 * Dynamic module manifest. A missing or broken module file degrades only that
 * module (registry marks it BLOCKED with the import error).
 * @type {ReadonlyArray<{ id: string, load: () => Promise<{ default?: Function }> }>}
 */
const MODULE_MANIFEST = Object.freeze([
  { id: 'agents', load: () => import('./lib/modules/a-agents.js') },
  { id: 'tools', load: () => import('./lib/modules/b-tools.js') },
  { id: 'sessions', load: () => import('./lib/modules/c-sessions.js') },
  { id: 'usage', load: () => import('./lib/modules/d-usage.js') },
  { id: 'meta', load: () => import('./lib/modules/e-meta.js') },
  { id: 'diagnostics', load: () => import('./lib/modules/f-diagnostics.js') },
  { id: 'templates', load: () => import('./lib/modules/g-templates.js') },
  { id: 'overview', load: () => import('./lib/modules/h-overview.js') },
  { id: 'instruction', load: () => import('./lib/modules/j-instruction.js') },
  { id: 'workspace', load: () => import('./lib/modules/k-workspace.js') },
  { id: 'health', load: () => import('./lib/modules/l-health.js') },
  { id: 'quota', load: () => import('./lib/modules/m-quota.js') },
  { id: 'remote', load: () => import('./lib/modules/n-remote.js') },
  { id: 'temperature', load: () => import('./lib/modules/o-temperature.js') },
  { id: 'timezone', load: () => import('./lib/modules/p-timezone.js') },
  { id: 'prefs', load: () => import('./lib/modules/q-prefs.js') },
])

/**
 * Build the plugin logger on top of the Cordis logger contract
 * (`ctx.logger.info(format, ...args)`), falling back to the console.
 * @param {{ logger?: { info?: Function, warn?: Function, error?: Function } }} ctx
 */
function makeLogger(ctx) {
  /** @param {'info' | 'warn' | 'error'} level @param {string} message */
  const emit = (level, message) => {
    try {
      const logger = ctx.logger
      if (logger !== undefined && typeof logger[level] === 'function') {
        const format = `[agent-control-center] ${message.replace(/%/g, '%%')}`
        logger[level](format)
        return
      }
    } catch {
      // A logger failure must never break a request path.
    }
    const line = `[agent-control-center] ${message}`
    if (level === 'error') console.error(line)
    else if (level === 'warn') console.warn(line)
    else console.log(line)
  }
  return {
    info: (message) => emit('info', message),
    warn: (message) => emit('warn', message),
    error: (message) => emit('error', message),
  }
}

/**
 * Activate the row.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} rawConfig
 */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const log = makeLogger(ctx)
  // Removing a config key is this plugin's decision; a deployment that still
  // carries it should be told, not crashed. `normalizeConfig` already dropped
  // the value, so this is the only place left to explain why it did nothing.
  const stale = REMOVED_FIELDS.filter((key) => rawConfig !== null && typeof rawConfig === 'object' && key in rawConfig)
  if (stale.length > 0) {
    log.warn(`ignoring removed config field(s): ${stale.join(', ')} — delete them from cordis.patch.yml; the feature they configured no longer exists`)
  }
  if (config.enabled === false) {
    log.info('disabled by config; no channel, no storage writes')
    return
  }
  const core = createCore({ ctx, config, log })
  core.version = VERSION
  const registry = createRegistry({ core, log: log.info })
  core.registry = registry
  registry.begin(MODULE_MANIFEST)
  // time-context zone override is owned by the `timezone` module so profile config
  // and state.json overrides share one hook and live UI changes need no restart.


  const boot = (async () => {
    try {
      await core.storage.ensureLayout()
      await core.storage.audit({ op: 'startup', result: 'ok', detail: `v${VERSION}` })
    } catch (error) {
      log.error(`storage initialisation failed: ${String(error?.message ?? error)}`)
    }
    await registry.whenReady().catch(() => {})
  })()
  core.boot = boot

  ctx.inject(['webServer'], (routeCtx) => {
    const webServer = routeCtx.get('webServer')
    if (webServer === undefined || typeof webServer.register !== 'function') {
      log.warn('webServer unavailable: HTTP channel disabled (module pages stay BLOCKED)')
      return
    }
    // Compatibility verdict: probed once after mount, then reported in /health
    // so a page can warn before a write on an untested host version.
    const compatibility = createCompatibility({ ctx: routeCtx, caps: core.caps, log: log.info })
    // Modules may read the live verdict (health.compat prefers it over re-evaluating).
    core.compatibility = compatibility
    let compatDetected = false
    void compatibility
      .ensure()
      .then(() => {
        compatDetected = true
      })
      .catch(() => {})
    const compatibilityHealth = () => {
      if (!compatDetected) return { status: 'detecting', level: 'unknown' }
      const verdict = compatibility.current()
      return {
        status: 'ready',
        level: verdict.level,
        version: verdict.version,
        versionSource: verdict.versionSource,
        versionKnown: verdict.versionKnown,
        tested: verdict.tested,
        readOnly: verdict.readOnly,
        limits: verdict.limits,
        reasons: verdict.reasons,
      }
    }
    const http = createHttp({
      prefix: HTTP_PREFIX,
      version: VERSION,
      log: log.error,
      getConnection: () => {
        try {
          return routeCtx.get('connection')
        } catch {
          return undefined
        }
      },
      onRequest: (info) => {
        if (info.probe === true) return
        core.recordAccess(info)
      },
      onRejected: (info) => {
        void core.storage
          .audit({ op: 'http.rejected', result: 'rejected', target: info.path, detail: `${info.method} ${info.status} from ${info.address}` })
          .catch(() => {})
      },
      dispatch: async (method, params, context) => {
        assertWriteAllowed(method, compatibilityHealth(), (msg, detail) => core.errors.forbidden(msg, detail))
        return registry.dispatch(method, params, context)
      },
      // Streams a finished workspace package; the module owns the file and the
      // HTTP layer only decides who may ask for it.
      download: async (request, response, url) => {
        const owner = registry.get('workspace')?.module
        if (owner === undefined || typeof owner.download !== 'function') {
          response.statusCode = 503
          response.setHeader('content-type', 'text/plain; charset=utf-8')
          response.end('workspace module unavailable')
          return
        }
        await owner.download(request, response, url)
      },
      health: async () => ({
        version: VERSION,
        compat: compatibilityHealth(),
        prefix: HTTP_PREFIX,
        startedAt: new Date(core.startedAt).toISOString(),
        storageRoot: core.storage.root,
        config: {
          exposeDelete: config.exposeDelete,
          maxBackups: config.maxBackups,
          usageRetentionDays: config.usageRetentionDays,
          aiAnalysisEnabled: config.aiAnalysisEnabled,
        },
        capabilities: core.caps.snapshot(),
        modules: await registry.refresh(),
      }),
    })
    routeCtx.effect(
      () => webServer.register({ kind: 'prefix', path: HTTP_PREFIX, handler: http.handler }),
      'agent-control-center: http route',
    )
    log.info(`http channel mounted at ${HTTP_PREFIX}`)
    /**
     * Ask the host layer about one (Host, Origin) pair by making a real loopback
     * request through the mounted prefix. `fetch` refuses to set `Host` (a
     * forbidden header), so this uses node:http directly; without the header the
     * probe would test the loopback authority instead of the declared one. The
     * answer is the deployment's own verdict: 403 = refused before the plugin,
     * 401 = trusted minus a credential, 200 = allowed. Used by the health page's
     * "test this address" action only.
     * @param {{ host: string, origin?: string }} input
     * @returns {Promise<{ status: number | null, detail: string }>}
     */
    core.accessProbe = async (input) => {
      let origin
      try {
        origin = routeCtx.get('webServer').getOrigin()
      } catch (error) {
        return { status: null, detail: `读取监听地址失败：${String(error?.message ?? error)}` }
      }
      const target = new URL(`${HTTP_PREFIX}/health`, origin)
      /** @type {Record<string, string>} */
      const headers = { host: input.host, 'x-acc-probe': '1' }
      if (typeof input.origin === 'string' && input.origin.length > 0) headers.origin = input.origin
      // `http` in this scope is the mounted channel, so the probe names node's modules explicitly.
      const transport = target.protocol === 'https:' ? nodeHttps : nodeHttp
      return await new Promise((resolve) => {
        const request = transport.request(
          { protocol: target.protocol, hostname: target.hostname, port: target.port, path: target.pathname, method: 'GET', headers, timeout: 5_000 },
          (response) => {
            response.resume()
            resolve({ status: response.statusCode ?? null, detail: '' })
          },
        )
        request.on('timeout', () => request.destroy(new Error('探测请求超时')))
        request.on('error', (error) => resolve({ status: null, detail: `探测请求失败：${String(error?.message ?? error)}` }))
        request.end()
      })
    }
  })
}
