/**
 * DSH Agent Control Center — Host half.
 *
 * One row, one HTTP channel (`/__agent-control-center`), eleven feature modules.
 * The row never blocks activation: no host service is a hard dependency, the
 * route mounts only where a Web carrier exists, and every module reports its
 * own FULL/PARTIAL/BLOCKED state through `/health`.
 *
 * @module dsh-agent-control-center
 */
import { createCore, normalizeConfig, REMOVED_FIELDS } from './lib/core/index.js'
import { createHttp } from './lib/core/http.js'
import { createCompatibility } from './lib/core/compat.js'
import { createRegistry } from './lib/core/registry.js'

export const name = 'dsh-agent-control-center'
/** Plugin version, mirrored in package.json. */
export const VERSION = '0.41.0'
/** Browser transport prefix. The client fetches it document-relative. */
export const HTTP_PREFIX = '/__agent-control-center'

/**
 * Explicit write methods: host-owned data (instruction files edited and backed
 * up, templates applied to disk, diagnostics repairs), host credentials
 * (OpenDesign login), and the plugin's own explicit mutations (user templates,
 * price overrides, time-zone/prefs overrides). A compatibility verdict of
 * readOnly or unknown refuses all of them;
 * read-only inspection and repair entry points stay available.
 */
export const HOST_WRITE_METHODS = Object.freeze([
  'agents.save',
  'agents.restore',
  'templates.apply',
  'templates.create',
  'templates.update',
  'templates.delete',
  'templates.import',
  'diagnostics.fix',
  'usage.prices.set',
  'timezone.set',
  'temperature.set',
  'usage.setEnabled',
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
  { id: 'usage', load: () => import('./lib/modules/d-usage.js') },
  { id: 'diagnostics', load: () => import('./lib/modules/f-diagnostics.js') },
  { id: 'templates', load: () => import('./lib/modules/g-templates.js') },
  { id: 'overview', load: () => import('./lib/modules/h-overview.js') },
  { id: 'health', load: () => import('./lib/modules/l-health.js') },
  { id: 'quota', load: () => import('./lib/modules/m-quota.js') },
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
  const core = createCore({ ctx, config, rawInput: rawConfig, log })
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
      health: async () => ({
        version: VERSION,
        compat: compatibilityHealth(),
        prefix: HTTP_PREFIX,
        startedAt: new Date(core.startedAt).toISOString(),
        storageRoot: core.storage.root,
        config: { ...core.config },
        capabilities: core.caps.snapshot(),
        modules: await registry.refresh(),
      }),
    })
    routeCtx.effect(
      () => webServer.register({ kind: 'prefix', path: HTTP_PREFIX, handler: http.handler }),
      'agent-control-center: http route',
    )
    log.info(`http channel mounted at ${HTTP_PREFIX}`)
  })
}
