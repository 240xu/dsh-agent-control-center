/**
 * H · Overview — lightweight host/plugin status aggregate for Settings & About.
 * Host services are queried in parallel and today's usage is read from the
 * cached `usage.today` view; it never triggers a full diagnostics pass or
 * AGENTS.md chain scan. Missing sources report an explicit reason, never 0.
 * @module dsh-agent-control-center/modules/overview
 */
import { readJsonSafe } from '../core/atomic.js'
import { detectVersion } from '../core/compat.js'
import path from 'node:path'
import { listSessionsBounded } from '../core/session-list.js'

/** @typedef {{ available: true, value: number } | { available: false, reason: string, hint?: string }} Count */

/** Sibling summary budget: the Overview degrades instead of waiting on a slow module. */
const SIBLING_TIMEOUT_MS = 2500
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

  /** Bounded call with a ref'd timer always cleared in finally. */
  async function boundedCall(fn, timeoutMs, label) {
    let timer = null
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs) }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }
  }

  return {
    id: 'overview',
    title: 'nav.overview',
    order: 10,
    requires: [],
    probe: () => ({ state: 'FULL', detail: '' }),
    methods: {
      /** Lightweight aggregated snapshot for Settings & About. @param {Record<string, any>} [params] */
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
        const sessionQuery = service('sessionQuery')
        const agentPresets = service('agentPresets')
        const tools = service('tools')

        const [dsh, sessionsResult, presetsResult, usageResult, backupsResult] = await Promise.all([
          boundedCall(dshVersion, 3000, 'dshVersion').catch(() => ({ unavailable: '版本探测超时' })),
          (async () => {
            if (typeof sessionQuery?.listSessions !== 'function') return unavailable('宿主未提供 sessionQuery 服务')
            try {
              const sessions = await listSessionsBounded(sessionQuery, { timeoutMs: 3000, ttlMs: 120_000 })
              return count(Array.isArray(sessions) ? sessions.length : 0)
            } catch (error) {
              return unavailable('读取会话列表失败', String(error?.message ?? error))
            }
          })(),
          (async () => {
            if (typeof agentPresets?.list !== 'function') return unavailable('宿主未提供 agentPresets 服务')
            try {
              const presets = await boundedCall(() => agentPresets.list(), 2500, 'agentPresets.list')
              return count(Array.isArray(presets) ? presets.length : 0)
            } catch (error) {
              return unavailable('读取 Agent 预设失败', String(error?.message ?? error))
            }
          })(),
          sibling('usage.today', refresh ? { refresh: true } : {}, SIBLING_TIMEOUT_MS),
          countBackupFiles(core),
        ])

        let countsTools
        if (typeof tools?.schemas === 'function') {
          try {
            const schemas = tools.schemas()
            countsTools = count(Array.isArray(schemas) ? schemas.length : 0)
          } catch (error) {
            countsTools = unavailable('读取工具注册表失败', String(error?.message ?? error))
          }
        } else {
          countsTools = unavailable('宿主未提供 tools 服务')
        }

        const counts = { sessions: sessionsResult, presets: presetsResult, tools: countsTools }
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
          usageToday: usageResult.ok
            ? {
                ...usageResult.value,
                totals: {
                  ...(usageResult.value?.totals ?? {}),
                  totalTokens: usageResult.value?.totals?.totalTokens ?? 0,
                },
                enabled: typeof usageResult.value?.enabled === 'boolean' ? usageResult.value.enabled : null,
              }
            : { available: false, reason: usageResult.reason, hint: usageResult.hint },
          agents: { available: false, reason: 'omitted', hint: '轻量概览不再扫描 AGENTS.md 链，请到 AGENTS.md 页查看' },
          diagnostics: { available: false, reason: 'omitted', hint: '轻量概览不触发诊断扫描，请到诊断页查看' },
          counters: { backups: backupsResult },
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
