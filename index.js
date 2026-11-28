/**
 * DSH Agent Control Center — Host half.
 *
 * One row, one HTTP channel (`/__agent-control-center`), nine feature modules.
 * The row never blocks activation: no host service is a hard dependency, the
 * route mounts only where a Web carrier exists, and every module reports its
 * own FULL/PARTIAL/BLOCKED state through `/health`.
 *
 * @module dsh-agent-control-center
 */
import { createCore, normalizeConfig } from './lib/core/index.js'
import { createHttp } from './lib/core/http.js'
import { createRegistry } from './lib/core/registry.js'

export const name = 'dsh-agent-control-center'
/** Plugin version, mirrored in package.json. */
export const VERSION = '0.1.0'
/** Browser transport prefix. The client fetches it document-relative. */
export const HTTP_PREFIX = '/__agent-control-center'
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
  { id: 'recovery', load: () => import('./lib/modules/i-recovery.js') },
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
  if (config.enabled === false) {
    log.info('disabled by config; no channel, no storage writes')
    return
  }
  const core = createCore({ ctx, config, log })
  core.version = VERSION
  const registry = createRegistry({ core, log: log.info })
  core.registry = registry
  registry.begin(MODULE_MANIFEST)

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
      dispatch: (method, params, context) => registry.dispatch(method, params, context),
      health: () => ({
        version: VERSION,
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
        modules: registry.refresh(),
      }),
    })
    routeCtx.effect(
      () => webServer.register({ kind: 'prefix', path: HTTP_PREFIX, handler: http.handler }),
      'agent-control-center: http route',
    )
    log.info(`http channel mounted at ${HTTP_PREFIX}`)
  })
}
