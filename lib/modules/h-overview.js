/**
 * H · Overview — the only module that aggregates others. Every number comes
 * from a host service or a sibling module's `*.summary` method; a missing
 * source is reported as unavailable with a reason and is never rendered as 0
 * (PROMPT-FINAL §4 模块 H).
 * @module dsh-agent-control-center/modules/overview
 */
import { readJsonSafe } from '../core/atomic.js'
import { detectVersion } from '../core/compat.js'
import path from 'node:path'

/** @typedef {{ available: true, value: number } | { available: false, reason: string, hint?: string }} Count */

/** Sibling summary budget: the Overview degrades instead of waiting on a slow module. */
const SIBLING_TIMEOUT_MS = 2500
/** A forced refresh may wait for a full diagnostics pass. */
const REFRESH_SIBLING_TIMEOUT_MS = 15000
/** Unique sentinel resolved by the timeout race. */
const SIBLING_TIMEOUT = Symbol('sibling-timeout')

/**
 * @param {number} value
 * @returns {Count}
 */
function count(value) {
  return { available: true, value }
}

/**
 * @param {string} reason
 * @param {string} [hint]
 * @returns {Count}
 */
function unavailable(reason, hint) {
  return { available: false, reason, ...(hint === undefined ? {} : { hint }) }
}

/**
 * @param {Record<string, any>} core
 */
export default function createModule(core) {
  /** @param {string} name */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /**
   * Call a sibling module method without letting its failure or its latency
   * break the page: a summary that takes longer than the budget degrades to an
   * explicit "timed out" result instead of blocking the Overview.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @param {number} [timeoutMs]
   */
  async function sibling(method, params = {}, timeoutMs = SIBLING_TIMEOUT_MS) {
    if (core.registry === undefined || typeof core.registry.dispatch !== 'function') {
      return { ok: false, code: 'not_ready', reason: '模块注册表尚未就绪' }
    }
    try {
      const value = await Promise.race([
        core.registry.dispatch(method, params, { internal: true }),
        new Promise((resolve) => {
          const timer = setTimeout(() => resolve(SIBLING_TIMEOUT), timeoutMs)
          if (typeof timer.unref === 'function') timer.unref()
        }),
      ])
      if (value === SIBLING_TIMEOUT) {
        return {
          ok: false,
          code: 'not_ready',
          reason: `模块仍在初始化（首次回放/扫描超过 ${Math.round(timeoutMs / 1000)} 秒），刷新后可见`,
          hint: method,
        }
      }
      return { ok: true, value }
    } catch (error) {
      return {
        ok: false,
        code: String(error?.code ?? 'error'),
        reason: String(error?.message ?? error),
        hint: error?.hint === undefined ? undefined : String(error.hint),
      }
    }
  }

  /** @param {unknown} anchor @returns {string | null} */
  function installDirFromAnchor(anchor) {
    if (typeof anchor !== 'string' || anchor.length === 0) return null
    const dir = path.dirname(path.resolve(anchor))
    const parts = dir.split(path.sep)
    const modulesIndex = parts.lastIndexOf('node_modules')
    if (modulesIndex > 0 && parts.slice(modulesIndex + 1).join('/') === '@deepseek-ai/dsh') {
      return parts.slice(0, modulesIndex).join(path.sep) || path.sep
    }
    return dir
  }

  /** @returns {string | null} */
  function profileName() {
    if (typeof process.env.DSH_PROFILE === 'string' && process.env.DSH_PROFILE.length > 0) return process.env.DSH_PROFILE
    const profileContext = service('profileContext')
    if (profileContext !== null && typeof profileContext === 'object') {
      const name = /** @type {{ name?: unknown }} */ (profileContext).name
      if (typeof name === 'string' && name.length > 0) return name
    }
    return null
  }

  /** @returns {Promise<{ version: string, installDir: string | null } | { unavailable: string }>} */
  async function dshVersion() {
    const installDir = process.env.DSH_INSTALL_DIR
    let unavailable = '未设置 DSH_INSTALL_DIR'
    if (typeof installDir === 'string' && installDir.length > 0) {
      try {
        const manifest = await core.paths.resolveRead(path.join(installDir, 'package.json'))
        const result = await readJsonSafe(manifest.absolute, { fallback: undefined })
        if (result.value !== null && typeof result.value === 'object') {
          const version = /** @type {Record<string, unknown>} */ (result.value).version
          if (typeof version === 'string' && version.length > 0) return { version, installDir }
          unavailable = 'package.json 没有 version 字段'
        } else {
          unavailable = '安装目录缺少可读的 package.json'
        }
      } catch (error) {
        unavailable = `无法读取安装目录：${String(error?.message ?? error)}`
      }
    }
    // A private install-root manifest may lack a version: keep probing
    // profileContext (installAnchor), the bundled DSH manifest, the process
    // entry, and module resolution through the shared detector.
    try {
      const detected = await detectVersion({ ctx: core.ctx })
      if (typeof detected.version === 'string' && detected.version.length > 0) {
        const profileContext = service('profileContext')
        const anchor = detected.path !== null
          ? detected.path
          : (profileContext !== null && typeof profileContext === 'object'
            ? /** @type {{ installAnchor?: unknown }} */ (profileContext).installAnchor
            : null)
        return { version: detected.version, installDir: installDirFromAnchor(anchor) ?? (typeof installDir === 'string' && installDir.length > 0 ? installDir : null) }
      }
    } catch {
      // fall through to the explicit reason below
    }
    return { unavailable }
  }

  return {
    id: 'overview',
    title: 'nav.overview',
    order: 10,
    requires: [],
    probe: () => ({ state: 'FULL', detail: '' }),
    methods: {
      /** One aggregated snapshot for the Overview page. @param {Record<string, any>} [params] */
      'overview.summary': async (params) => {
        const refresh = params !== null && typeof params === 'object' && params.refresh === true
        const caps = core.caps.snapshot()
        const missing = Object.entries(caps)
          .filter(([, value]) => !value.present)
          .map(([name]) => name)
        const modules = core.registry.list().map((entry) => ({
          id: entry.id,
          titleKey: entry.titleKey,
          state: entry.state,
          detail: entry.detail,
          methodCount: entry.methods.length,
        }))
        const dsh = await dshVersion()

        /** @type {Record<string, Count>} */
        const counts = {}

        const sessionQuery = service('sessionQuery')
        if (typeof sessionQuery?.listSessions === 'function') {
          try {
            const sessions = await sessionQuery.listSessions()
            counts.sessions = count(Array.isArray(sessions) ? sessions.length : 0)
          } catch (error) {
            counts.sessions = unavailable('读取会话列表失败', String(error?.message ?? error))
          }
        } else {
          counts.sessions = unavailable('宿主未提供 sessionQuery 服务')
        }

        const agentPresets = service('agentPresets')
        if (typeof agentPresets?.list === 'function') {
          try {
            const presets = await agentPresets.list()
            counts.presets = count(Array.isArray(presets) ? presets.length : 0)
          } catch (error) {
            counts.presets = unavailable('读取 Agent 预设失败', String(error?.message ?? error))
          }
        } else {
          counts.presets = unavailable('宿主未提供 agentPresets 服务')
        }

        const tools = service('tools')
        if (typeof tools?.schemas === 'function') {
          try {
            const schemas = tools.schemas()
            counts.tools = count(Array.isArray(schemas) ? schemas.length : 0)
          } catch (error) {
            counts.tools = unavailable('读取工具注册表失败', String(error?.message ?? error))
          }
        } else {
          counts.tools = unavailable('宿主未提供 tools 服务')
        }

        const forward = refresh ? { refresh: true } : {}
        const agentsSummary = await sibling('agents.summary', forward)
        const usageSummary = await sibling('usage.summary', forward)
        const diagnosticsSummary = await sibling('diagnostics.summary', forward, refresh ? REFRESH_SIBLING_TIMEOUT_MS : SIBLING_TIMEOUT_MS)

        return {
          generatedAt: new Date().toISOString(),
          pluginVersion: core.version,
          environment: {
            pluginVersion: core.version,
            dshVersion: 'version' in dsh ? dsh.version : null,
            dshVersionReason: 'unavailable' in dsh ? dsh.unavailable : null,
            installDir: 'installDir' in dsh ? dsh.installDir : process.env.DSH_INSTALL_DIR ?? null,
            node: process.version,
            platform: `${process.platform}/${process.arch}`,
            profile: profileName(),
            cwd: process.cwd(),
            storageRoot: core.storage.root,
            readOnly: core.compatibility && typeof core.compatibility.current === 'function'
              ? core.compatibility.current().readOnly === true
              : false,
            compatStatus: core.compatibility ? 'ready' : 'unavailable',
          },
          capabilities: { present: Object.keys(caps).length - missing.length, total: Object.keys(caps).length, missing },
          modules,
          counts,
          usageToday: usageSummary.ok ? usageSummary.value : { available: false, reason: usageSummary.reason, hint: usageSummary.hint },
          agents: agentsSummary.ok ? agentsSummary.value : { available: false, reason: agentsSummary.reason, hint: agentsSummary.hint },
          diagnostics: diagnosticsSummary.ok
            ? diagnosticsSummary.value
            : { available: false, reason: diagnosticsSummary.reason, hint: diagnosticsSummary.hint },
          counters: {
            backups: await countBackupFiles(core),
          },
        }
      },
      /** Small summary consumed by the Overview and Diagnostics pages. */
      'overview.summary.short': async () => {
        const modules = core.registry.list()
        return {
          blocked: modules.filter((entry) => entry.state === 'BLOCKED').length,
          partial: modules.filter((entry) => entry.state === 'PARTIAL' || entry.state === 'ALTERNATIVE').length,
          total: modules.length,
        }
      },
    },
  }
}

/**
 * @param {Record<string, any>} core
 * @returns {Promise<Count>}
 */
async function countBackupFiles(core) {
  try {
    return count(await core.storage.countBackups())
  } catch (error) {
    return unavailable('读取备份目录失败', String(error?.message ?? error))
  }
}
