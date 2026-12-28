/**
 * F · System diagnostics — read-only probing of the running deployment.
 *
 * Every probe answers three questions for the UI: what was observed (evidence),
 * what breaks when it is unhealthy (impact), and what the user can do (action).
 * A probe never mutates host data. `diagnostics.fix` only ever touches the
 * plugin's own storage (layout, tmp residue, its own state document) and always
 * re-runs the probe so the caller sees the before/after status.
 *
 * @module dsh-agent-control-center/modules/diagnostics
 */
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { listDirSafe, readJsonSafe, readTextSafe, removeFileSafe, statSafe, writeFileAtomic } from '../core/atomic.js'
import { createCache, resolveCacheTtlMs, scheduleWarmup, withCacheMeta } from '../core/cache.js'
import { notFound, unsupported, forbidden, badRequest } from '../core/errors.js'
import { detectVersion } from '../core/compat.js'
import { CONFIG_DEFAULTS } from '../core/index.js'
import { nowIso, redact, strParam } from '../core/util.js'

/** The plugin's own `state.json` format version (see core/store.js). */
const STATE_VERSION = 1
/** Audit file rotation threshold mirrored from core/store.js. */
const AUDIT_MAX_BYTES = 4 * 1024 * 1024
/** A tmp file younger than this may be an in-flight atomic write. */
const TMP_STALE_MS = 60_000
/** Diagnostics result cache lifetime for `diagnostics.summary` (overview page). */
const SUMMARY_TTL_MS = 5 * 60_000
/** Default lifetime of a full pass; `config.cacheTtlMs` overrides it. */
const CACHE_TTL_MS = 30_000
/** One full pass per group (plus the all-groups key); never unbounded. */
const CACHE_MAX_ENTRIES = 8
/** Capability names whose absence means the product cannot work at all. */
const CRITICAL_CAPABILITIES = Object.freeze(['webServer', 'connection', 'fs', 'storage'])
/** Ordering used to compare two statuses. */
const RANK = Object.freeze({ ok: 0, unknown: 1, warn: 2, error: 3 })
/** Ceiling for the generated AI prompt, in bytes. */
const PROMPT_MAX_BYTES = 8192
/** Room the closing sections always need; anomalies never consume it. */
const PROMPT_RESERVE_BYTES = 400
/**
 * Smallest ceiling a caller may ask for. The header, environment, config and
 * question sections are the instruction itself and are never truncated, so a
 * request below their combined size could not be honoured.
 */
const PROMPT_MIN_BYTES = 2048

/**
 * @param {Record<string, any>} core
 */
export default function createModule(core) {
  const { util, storage } = core
  // A full pass re-probes every subsystem, including sibling modules, so the
  // document is borrowed for one short TTL; the derived overview counts live
  // longer because the overview renders on every navigation.
  const reportCache = createCache({
    ttlMs: () => resolveCacheTtlMs(core.config, 'diagnostics', CACHE_TTL_MS),
    maxEntries: CACHE_MAX_ENTRIES,
    label: 'diagnostics:report',
  })
  const summaryCache = createCache({ ttlMs: () => resolveCacheTtlMs(core.config, 'diagnosticsSummary', SUMMARY_TTL_MS), maxEntries: 4, label: 'diagnostics:summary' })

  /**
   * Cache-key fingerprint of the process-wide inputs a report depends on. The
   * wall clock is absent on purpose: two passes one second apart are one entry.
   * @param {string | undefined} group
   * @returns {string}
   */
  function reportKey(group) {
    return JSON.stringify([
      'diagnostics.run',
      group ?? '*',
      process.cwd(),
      process.env.DSH_HOME ?? null,
      process.env.DSH_INSTALL_DIR ?? null,
      process.env.DSH_PROFILE ?? null,
      typeof core.config.dshHome === 'string' ? core.config.dshHome : null,
      core.version,
    ])
  }

  /**
   * The four counters that make cache behaviour observable from the API.
   * @returns {{ entries: number, hits: number, misses: number, inflight: number }}
   */
  function cacheStats() {
    const stats = reportCache.stats()
    return { entries: stats.entries, hits: stats.hits, misses: stats.misses, inflight: stats.inflight }
  }

  /** @param {string} name @returns {any} */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /** @param {unknown} value @returns {boolean} */
  function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  }

  /** @param {unknown} error @returns {string} one stable, short diagnostic string */
  function describeError(error) {
    if (isObject(error)) {
      const code = typeof error.code === 'string' ? error.code : undefined
      const message = typeof error.message === 'string' ? error.message : String(error)
      return redact(code === undefined ? message : `${code}: ${message}`, 300)
    }
    return redact(String(error), 300)
  }

  /**
   * Call a sibling module method through the registry. A missing module is a
   * normal outcome here: diagnostics reports the degradation instead of failing.
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @returns {Promise<{ ok: true, value: any } | { ok: false, code: string, reason: string }>}
   */
  async function sibling(method, params = {}) {
    if (core.registry === undefined || typeof core.registry.dispatch !== 'function') {
      return { ok: false, code: 'not_ready', reason: '模块注册表尚未就绪' }
    }
    try {
      return { ok: true, value: await core.registry.dispatch(method, params, { internal: true }) }
    } catch (error) {
      return {
        ok: false,
        code: isObject(error) && typeof error.code === 'string' ? error.code : 'error',
        reason: describeError(error),
      }
    }
  }

  /** @param {string} candidate @returns {Promise<{ absolute: string } | { error: string }>} */
  async function fenceRead(candidate) {
    try {
      return { absolute: (await core.paths.resolveRead(candidate)).absolute }
    } catch (error) {
      return { error: describeError(error) }
    }
  }

  /** Resolve the DSH install directory from the environment. @returns {string | null} */
  function installDir() {
    const value = process.env.DSH_INSTALL_DIR
    return typeof value === 'string' && path.isAbsolute(value) ? value : null
  }

  /** @param {{ installAnchor?: unknown }} | undefined profileContext @returns {string | null} */
  function profileNameOf(profileContext) {
    if (typeof process.env.DSH_PROFILE === 'string' && process.env.DSH_PROFILE.length > 0) return process.env.DSH_PROFILE
    if (profileContext !== null && profileContext !== undefined && typeof profileContext === 'object') {
      const name = profileContext.name
      if (typeof name === 'string' && name.length > 0) return name
    }
    return null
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

  /** @returns {Promise<Record<string, any>>} the environment fingerprint shared by report/overview */
  async function environment() {
    const dir = installDir()
    let dshVersion = null
    let dshVersionSource = 'unknown'
    let profileContext
    try {
      profileContext = typeof core.ctx?.get === 'function' ? core.ctx.get('profileContext') : undefined
    } catch {
      profileContext = undefined
    }
    if (dir !== null) {
      const resolved = await fenceRead(path.join(dir, 'package.json'))
      if ('absolute' in resolved) {
        const manifest = await readJsonSafe(resolved.absolute, { fallback: undefined })
        if (isObject(manifest.value) && typeof manifest.value.version === 'string') {
          dshVersion = manifest.value.version
          dshVersionSource = 'install-dir'
        } else {
          dshVersionSource = 'install-dir-unreadable'
        }
      } else {
        dshVersionSource = 'install-dir-outside-fence'
      }
    } else {
      dshVersionSource = 'DSH_INSTALL_DIR-unset'
    }
    // A private install-root manifest may lack a version: keep probing the
    // shared detector (profileContext installAnchor, bundled manifest, process
    // entry, module resolution) before reporting the version as unknown.
    if (dshVersion === null) {
      try {
        const detected = await detectVersion({ ctx: core.ctx })
        if (typeof detected.version === 'string' && detected.version.length > 0) {
          dshVersion = detected.version
          dshVersionSource = detected.source
        }
      } catch {
        // keep the existing source/reason
      }
    }
    return {
      pluginVersion: core.version,
      dshVersion,
      dshVersionSource,
      installDir: dir ?? installDirFromAnchor(profileContext?.installAnchor),
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      profile: profileNameOf(profileContext),
      cwd: process.cwd(),
      dshHome: typeof core.config.dshHome === 'string' ? core.config.dshHome : null,
      storageRoot: storage.root,
      pid: process.pid,
      uptimeSeconds: Math.max(0, Math.round((Date.now() - core.startedAt) / 1000)),
      generatedAt: nowIso(),
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Individual probes                                                         */
  /* ------------------------------------------------------------------------ */

  /** @returns {Promise<Record<string, any>>} */
  async function checkIdentity() {
    const env = await environment()
    if (typeof env.dshVersion === 'string' && env.dshVersion.length > 0) {
      return {
        status: 'ok',
        evidence: `dsh=${env.dshVersion} source=${env.dshVersionSource} node=${env.node} platform=${env.platform} profile=${env.profile ?? 'unset'}`,
        details: env,
      }
    }
    return {
      status: 'warn',
      evidence: `dsh-version=unknown source=${env.dshVersionSource} node=${env.node} platform=${env.platform}`,
      details: env,
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkPlugins() {
    const manager = service('pluginManager')
    const inventory = service('pluginInventory')
    /** @type {any[] | null} */
    let rows = null
    let source = 'none'
    let managementAvailable = null
    // `pluginManager.listPlugins()` is the authoritative row list (it adds the
    // persistent patch target and read-only reason). `pluginInventory.list()` is
    // the cheaper fallback when the manager is not composed.
    if (manager !== undefined && typeof manager?.listPlugins === 'function') {
      const list = await manager.listPlugins()
      if (Array.isArray(list)) {
        rows = list
        source = 'pluginManager.listPlugins'
      }
    }
    if (rows === null && inventory !== undefined && typeof inventory?.list === 'function') {
      const snapshot = await inventory.list()
      if (isObject(snapshot) && Array.isArray(snapshot.entries)) {
        rows = snapshot.entries
        source = 'pluginInventory.list'
        managementAvailable = snapshot.managementAvailable === true
      }
    }
    if (rows === null) {
      return {
        status: 'unknown',
        evidence: `plugin-inventory=unavailable (pluginInventory/pluginManager 均不可用) storage=${storage.root}`,
        details: { source: null },
      }
    }
    const failed = rows.filter((row) => row?.fiberPhase === 'failed' || (typeof row?.diagnostic === 'string' && row.diagnostic.length > 0))
    const disabled = rows.filter((row) => row?.enabled === false)
    const active = rows.filter((row) => row?.fiberPhase === 'active')
    const controllable = rows.filter((row) => typeof row?.patchId === 'string' && row.patchId.length > 0)
    const own = rows.find((row) => row?.moduleName === 'dsh-agent-control-center' || /agent-control-center/.test(String(row?.entryId ?? '')))
    const parts = [
      `source=${source}`,
      `total=${rows.length}`,
      `active=${active.length}`,
      `failed=${failed.length}`,
      `disabled=${disabled.length}`,
      `controllable=${controllable.length}`,
      `own=${own === undefined ? 'absent' : String(own.fiberPhase ?? 'unknown')}`,
    ]
    if (own === undefined && source !== 'none') parts.push('own-row-missing=true')
    /** @type {'ok' | 'warn' | 'error'} */
    let status = 'ok'
    if (failed.length > 0) status = 'error'
    else if (own === undefined) status = 'warn'
    return {
      status,
      evidence: parts.join(' '),
      details: {
        source,
        total: rows.length,
        active: active.length,
        disabled: disabled.length,
        managementAvailable: source === 'pluginManager.listPlugins' ? true : managementAvailable,
        failed: failed.slice(0, 10).map((row) => ({
          entryId: String(row?.entryId ?? ''),
          moduleName: String(row?.moduleName ?? ''),
          diagnostic: typeof row?.diagnostic === 'string' ? redact(row.diagnostic, 300) : '',
        })),
        disabledNames: disabled.slice(0, 40).map((row) => String(row?.moduleName ?? row?.entryId ?? '')),
        own: own === undefined ? null : {
          entryId: String(own.entryId ?? ''),
          enabled: own.enabled !== false,
          fiberPhase: own.fiberPhase ?? null,
        },
      },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkCapabilities() {
    const snapshot = core.caps.snapshot()
    const names = Object.keys(snapshot).sort()
    const present = names.filter((name) => snapshot[name].present === true)
    const missing = names.filter((name) => snapshot[name].present !== true)
    const incomplete = present.filter((name) => typeof snapshot[name].detail === 'string' && snapshot[name].detail.length > 0)
    const criticalMissing = CRITICAL_CAPABILITIES.filter((name) => missing.includes(name))
    const status = criticalMissing.length > 0 ? 'error' : missing.length > 0 || incomplete.length > 0 ? 'warn' : 'ok'
    return {
      status,
      evidence: `present=${present.length}/${names.length} missing=${missing.length > 0 ? missing.join(',') : 'none'} incomplete=${incomplete.length > 0 ? incomplete.join(',') : 'none'} criticalMissing=${criticalMissing.length > 0 ? criticalMissing.join(',') : 'none'}`.slice(0, 600),
      details: {
        total: names.length,
        present: present.length,
        missing,
        criticalMissing,
        capabilities: names.map((name) => ({
          name,
          present: snapshot[name].present === true,
          methods: Array.isArray(snapshot[name].methods) ? snapshot[name].methods : [],
          detail: typeof snapshot[name].detail === 'string' ? snapshot[name].detail : '',
        })),
      },
    }
  }

  /**
   * A preset names a plugin as `package` or `package/subpath`. When the package
   * is installed but its `exports` map has no such subpath, the host can only say
   * "never started" — the real cause is a declaration the installed version does
   * not provide, and naming it is what makes the warning actionable.
   * @param {string} pluginName
   * @returns {Promise<string | null>}
   */
  async function explainMissingSubpath(pluginName) {
    const match = /^((?:@[^/]+\/)?[^/]+)\/(.+)$/u.exec(String(pluginName ?? ''))
    if (match === null) return null
    const dir = installDir()
    if (dir === null) return null
    const manifestPath = path.join(dir, 'node_modules', ...match[1].split('/'), 'package.json')
    const manifest = await readJsonSafe(manifestPath, { fallback: undefined })
    if (!isObject(manifest.value)) return null
    const exportsField = manifest.value.exports
    if (!isObject(exportsField)) return null
    const subpath = `./${match[2]}`
    if (Object.hasOwn(exportsField, subpath)) return null
    const available = Object.keys(exportsField).filter((key) => key.startsWith('./')).slice(0, 6)
    return `${match[1]} 没有导出 ${subpath}（该版本提供：${available.join(' / ') || '无子路径'}）`
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkPresets() {
    const presets = service('agentPresets')
    if (presets === undefined || typeof presets?.list !== 'function') {
      return { status: 'unknown', evidence: 'agentPresets.list=unavailable（宿主未提供预设注册表）', details: { count: null } }
    }
    const list = await presets.list()
    const rows = Array.isArray(list) ? list : []
    let defaultId = null
    try {
      defaultId = typeof presets.defaultId === 'string' ? presets.defaultId : null
    } catch {
      defaultId = null
    }
    const broken = rows.filter((row) => typeof row?.broken === 'string' && row.broken.length > 0)
    const defaultResolved = defaultId === null ? null : rows.some((row) => row?.id === defaultId)
    /** @type {'ok' | 'warn'} */
    let status = 'ok'
    if (rows.length === 0 || broken.length > 0 || defaultResolved === false) status = 'warn'
    return {
      status,
      evidence: `presets=${rows.length} default=${defaultId ?? 'unknown'} defaultResolved=${defaultResolved === null ? 'unknown' : String(defaultResolved)} broken=${broken.length}`,
      details: {
        count: rows.length,
        ids: rows.slice(0, 40).map((row) => String(row?.id ?? '')),
        defaultId,
        defaultResolved,
        broken: await Promise.all(broken.slice(0, 10).map(async (row) => {
          const id = String(row?.id ?? '')
          const reason = redact(String(row?.broken ?? ''), 240)
          // `never started` alone is not actionable; the missing export is.
          const nameMatch = /^([^\s(:]+)\s*(?:\(([^)]+)\))?/u.exec(reason)
          const declared = nameMatch?.[2] !== undefined ? nameMatch[2].trim() : null
          const hint = declared === null ? null : await explainMissingSubpath(declared)
          return { id, broken: reason, ...(hint === null ? {} : { hint }) }
        })),
      },
    }
  }

  /**
   * Budget fallback when module A is unavailable: read the instruction row's
   * `maxBytes` from the profile patch, then the bundled base defaults.
   * @returns {Promise<{ maxBytes: number | null, source: string }>}
   */
  async function instructionBudgetFallback() {
    const profile = typeof process.env.DSH_PROFILE === 'string' ? process.env.DSH_PROFILE : 'web'
    const dshHome = typeof core.config.dshHome === 'string' ? core.config.dshHome : null
    /** @type {Array<{ file: string, source: string }>} */
    const candidates = []
    if (dshHome !== null) candidates.push({ file: path.join(dshHome, 'profiles', profile, 'cordis.patch.yml'), source: 'profile-file' })
    const dir = installDir()
    if (dir !== null) candidates.push({ file: path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-base', 'cordis.patch.yml'), source: 'bundled-default' })
    for (const candidate of candidates) {
      const resolved = await fenceRead(candidate.file)
      if (!('absolute' in resolved)) continue
      const read = await readTextSafe(resolved.absolute)
      if (!read.exists) continue
      const maxBytes = scanInstructionMaxBytes(read.text)
      if (maxBytes !== null) return { maxBytes, source: candidate.source }
    }
    return { maxBytes: null, source: 'unknown' }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkInstructions() {
    const result = await sibling('agents.files', {})
    if (result.ok && isObject(result.value) && Array.isArray(result.value.items)) {
      const value = result.value
      const items = value.items
      const available = items.filter((item) => item?.available !== false)
      const unreadable = items.filter((item) => item?.available === false)
      const chains = isObject(value.chains) ? value.chains : {}
      const budget = isObject(value.budget) ? value.budget : {}
      const totalBytes = available.reduce((sum, item) => sum + (typeof item?.bytes === 'number' ? item.bytes : 0), 0)
      const chainReports = Object.entries(chains).map(([name, chain]) => ({
        name,
        bytes: typeof chain?.bytes === 'number' ? chain.bytes : 0,
        maxBytes: typeof chain?.maxBytes === 'number' ? chain.maxBytes : null,
        omitted: Array.isArray(chain?.omitted) ? chain.omitted.length : 0,
        truncated: Array.isArray(chain?.truncated) ? chain.truncated.length : 0,
      }))
      const overBudget = chainReports.filter((chain) => chain.maxBytes !== null && chain.bytes > chain.maxBytes)
      const nearBudget = chainReports.filter((chain) => chain.maxBytes !== null && chain.bytes > chain.maxBytes * 0.8)
      const maxBytes = typeof budget.maxBytes === 'number' ? budget.maxBytes : null
      /** @type {'ok' | 'warn' | 'error'} */
      let status = 'ok'
      if (unreadable.length > 0 || overBudget.length > 0) status = 'error'
      else if (available.length === 0 || nearBudget.length > 0) status = 'warn'
      return {
        status,
        evidence: `files=${available.length} unreadable=${unreadable.length} bytes=${totalBytes} budget=${maxBytes === null ? 'unknown' : maxBytes} budgetSource=${String(budget.source ?? 'unknown')} overBudget=${overBudget.length} nearBudget=${nearBudget.length} source=module-a`,
        details: {
          source: 'module-a',
          files: available.length,
          totalBytes,
          maxBytes,
          budgetSource: typeof budget.source === 'string' ? budget.source : 'unknown',
          chains: chainReports,
          unreadable: unreadable.slice(0, 10).map((item) => String(item?.path ?? item?.displayPath ?? '')),
          paths: available.slice(0, 40).map((item) => ({ path: String(item?.path ?? ''), source: String(item?.source ?? '') })),
        },
      }
    }
    // Degraded path: module A is absent or failed. Probe the two most common
    // instruction files directly and report that the chain is only partial.
    const dshHome = typeof core.config.dshHome === 'string' ? core.config.dshHome : null
    /** @type {Array<{ path: string, source: string, bytes: number | null, readable: boolean }>} */
    const files = []
    const candidates = []
    if (dshHome !== null) candidates.push({ file: path.join(dshHome, 'AGENTS.md'), source: 'user-global' })
    candidates.push({ file: path.join(process.cwd(), 'AGENTS.md'), source: 'project' })
    candidates.push({ file: path.join(process.cwd(), 'CLAUDE.md'), source: 'project' })
    for (const candidate of candidates) {
      const resolved = await fenceRead(candidate.file)
      if (!('absolute' in resolved)) {
        files.push({ path: candidate.file, source: candidate.source, bytes: null, readable: false })
        continue
      }
      const read = await readTextSafe(resolved.absolute)
      if (!read.exists) continue
      files.push({ path: resolved.absolute, source: candidate.source, bytes: read.bytes, readable: true })
    }
    const budget = await instructionBudgetFallback()
    const readable = files.filter((file) => file.readable)
    const totalBytes = readable.reduce((sum, file) => sum + (file.bytes ?? 0), 0)
    const over = budget.maxBytes !== null && totalBytes > budget.maxBytes
    const status = readable.length === 0 ? 'unknown' : over ? 'error' : 'warn'
    return {
      status,
      evidence: `module-a=unavailable(${result.ok ? 'no-files' : `${result.code}`}) partial=true files=${readable.length} bytes=${totalBytes} budget=${budget.maxBytes === null ? 'unknown' : budget.maxBytes} budgetSource=${budget.source} overBudget=${over}`,
      details: {
        source: 'fallback',
        moduleA: result.ok ? null : { code: result.code, reason: result.reason },
        files: files.slice(0, 20),
        totalBytes,
        maxBytes: budget.maxBytes,
        budgetSource: budget.source,
        overBudget: over,
        partial: true,
      },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkAgentsHealth() {
    const result = await sibling('agents.validate', {})
    if (!result.ok || !isObject(result.value)) {
      return {
        status: 'unknown',
        evidence: `module-a=unavailable(${result.ok ? 'no-result' : `${result.code}: ${result.reason}`})`,
        details: { counts: null },
      }
    }
    const value = result.value
    const counts = isObject(value.counts) ? value.counts : {}
    const errors = typeof counts.error === 'number' ? counts.error : 0
    const warns = typeof counts.warn === 'number' ? counts.warn : 0
    const infos = typeof counts.info === 'number' ? counts.info : 0
    const items = Array.isArray(value.items) ? value.items : []
    const budget = isObject(value.budget) ? value.budget : {}
    const status = errors > 0 ? 'error' : warns > 0 ? 'warn' : 'ok'
    const rules = {}
    for (const item of items) {
      const rule = String(item?.rule ?? item?.type ?? 'unknown')
      rules[rule] = (rules[rule] ?? 0) + 1
    }
    return {
      status,
      evidence: `errors=${errors} warn=${warns} info=${infos} rules=${Object.entries(rules).map(([rule, count]) => `${rule}:${count}`).join(',') || 'none'} overBudget=${budget.overBudget === true}`,
      details: {
        counts: { error: errors, warn: warns, info: infos },
        rules,
        overBudget: budget.overBudget === true,
        issues: items.slice(0, 30).map((item) => ({
          file: String(item?.file ?? item?.path ?? ''),
          line: typeof item?.line === 'number' ? item.line : null,
          rule: String(item?.rule ?? item?.type ?? ''),
          severity: String(item?.severity ?? ''),
          category: String(item?.category ?? 'deterministic'),
        })),
      },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkTools() {
    const tools = service('tools')
    /** @type {any[] | null} */
    let rows = null
    let source = 'none'
    if (tools !== undefined && typeof tools?.definitions === 'function') {
      const definitions = tools.definitions()
      if (Array.isArray(definitions)) {
        rows = definitions
        source = 'tools.definitions'
      }
    }
    if (rows === null && tools !== undefined && typeof tools?.schemas === 'function') {
      const schemas = tools.schemas()
      if (Array.isArray(schemas)) {
        rows = schemas
        source = 'tools.schemas'
      }
    }
    if (rows === null) {
      return { status: 'unknown', evidence: 'tools.definitions/schemas=unavailable（宿主未提供工具注册表）', details: { count: null } }
    }
    const names = rows.map((row) => row?.name)
    const invalid = rows.filter((row) => typeof row?.name !== 'string' || row.name.length === 0)
    const duplicates = names.filter((name, index) => typeof name === 'string' && names.indexOf(name) !== index)
    const uniqueDuplicates = [...new Set(duplicates)]
    const status = invalid.length > 0 || uniqueDuplicates.length > 0 ? 'error' : rows.length === 0 ? 'warn' : 'ok'
    return {
      status,
      evidence: `source=${source} tools=${rows.length} invalid=${invalid.length} duplicates=${uniqueDuplicates.length > 0 ? uniqueDuplicates.join(',') : 'none'}`.slice(0, 600),
      details: {
        source,
        count: rows.length,
        names: names.filter((name) => typeof name === 'string').slice(0, 120),
        duplicates: uniqueDuplicates,
        invalid: invalid.length,
      },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkSessionsList() {
    const sessionQuery = service('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery?.listSessions !== 'function') {
      return { status: 'unknown', evidence: 'sessionQuery.listSessions=unavailable', details: { total: null } }
    }
    const records = await sessionQuery.listSessions()
    const rows = Array.isArray(records) ? records : []
    const live = rows.filter((record) => record?.live === true).length
    const persisted = rows.filter((record) => record?.persisted === true).length
    return {
      status: 'ok',
      evidence: `sessions=${rows.length} live=${live} persisted=${persisted}`,
      details: {
        total: rows.length,
        live,
        persisted,
        sample: rows.slice(0, 20).map((record) => ({
          id: String(record?.header?.id ?? ''),
          createdAt: typeof record?.header?.createdAt === 'number' ? record.header.createdAt : null,
          cwd: typeof record?.header?.cwd === 'string' ? record.header.cwd : null,
          live: record?.live === true,
          persisted: record?.persisted === true,
        })),
      },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkSessionsDetail() {
    const sessionQuery = service('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery?.listSessions !== 'function') {
      return { status: 'unknown', evidence: 'sessionQuery=unavailable', details: { sampleId: null } }
    }
    const records = await sessionQuery.listSessions()
    const rows = Array.isArray(records) ? records : []
    if (rows.length === 0) {
      return { status: 'unknown', evidence: 'no-sessions-to-read（宿主会话存储为空，无法验证详情读取）', details: { sampleId: null } }
    }
    const sample = rows[0]
    const id = sample?.header?.id
    if (typeof id !== 'string' && typeof id !== 'number') {
      return { status: 'warn', evidence: 'session-id-unreadable', details: { sampleId: null } }
    }
    /** @type {string[]} */
    const parts = [`sample=${String(id).slice(0, 24)}`]
    let failures = 0
    let eventCount = null
    if (typeof sessionQuery?.listEvents === 'function') {
      try {
        const events = await sessionQuery.listEvents(id)
        eventCount = Array.isArray(events) ? events.length : 0
        parts.push(`events=${eventCount}`)
      } catch (error) {
        failures += 1
        parts.push(`events=failed(${describeError(error)})`)
      }
    }
    let titleReadable = null
    if (typeof sessionQuery?.readTitle === 'function') {
      try {
        const title = await sessionQuery.readTitle(id)
        titleReadable = isObject(title)
        parts.push(`title=${titleReadable ? 'readable' : 'none'}`)
      } catch (error) {
        failures += 1
        parts.push(`title=failed(${describeError(error)})`)
      }
    }
    const status = failures > 0 ? 'warn' : 'ok'
    return {
      status,
      evidence: parts.join(' ').slice(0, 600),
      details: { sampleId: String(id), eventCount, titleReadable, failures },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkSessionsSearch() {
    const sessionQuery = service('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery?.searchSessions !== 'function') {
      return { status: 'unknown', evidence: 'sessionQuery.searchSessions=unavailable', details: { available: null } }
    }
    try {
      await sessionQuery.searchSessions({ query: 'acc-diagnostics-probe', limit: 1 })
      return { status: 'ok', evidence: 'search=available probe=ok', details: { available: true, code: null } }
    } catch (error) {
      const code = isObject(error) && typeof error.code === 'string' ? error.code : 'unknown'
      const disabled = code === 'SESSION_QUERY_SEARCH_DISABLED'
      return {
        status: 'warn',
        evidence: `search=${disabled ? 'disabled-by-deployment' : 'failed'} code=${code}`,
        details: { available: false, code, hint: describeError(error) },
      }
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkSessionsArchive() {
    const registry = service('workspaceRegistry')
    const controller = service('workspaceController')
    const has = (name) => (registry !== undefined && typeof registry?.[name] === 'function') || (controller !== undefined && typeof controller?.[name] === 'function')
    const archive = has('archiveSession')
    const unarchive = has('unarchiveSession')
    const status = archive && unarchive ? 'ok' : archive ? 'warn' : 'error'
    return {
      status,
      evidence: `archiveSession=${String(archive)} unarchiveSession=${String(unarchive)}`,
      details: { archive, unarchive },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkUsage() {
    const usage = await sibling('usage.summary')
    if (usage.ok && isObject(usage.value) && usage.value.available !== false) {
      const value = usage.value
      return {
        status: 'ok',
        evidence: `module-d=available calls=${typeof value.calls === 'number' ? value.calls : 'unknown'} tokens=${typeof value.totalTokens === 'number' ? value.totalTokens : 'unknown'} date=${String(value.date ?? 'unknown')}`,
        details: { source: 'module-d', calls: typeof value.calls === 'number' ? value.calls : null },
      }
    }
    const sessionQuery = service('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery?.listSessions !== 'function' || typeof sessionQuery?.listEvents !== 'function') {
      return {
        status: 'unknown',
        evidence: `module-d=unavailable(${usage.ok ? 'no-result' : usage.code}) sessionQuery=unavailable`,
        details: { source: null },
      }
    }
    const records = await sessionQuery.listSessions()
    const rows = Array.isArray(records) ? records : []
    if (rows.length === 0) {
      return { status: 'unknown', evidence: 'module-d=unavailable no-sessions（无历史事件可探测）', details: { source: null } }
    }
    const id = rows[0]?.header?.id
    let assistantEvents = 0
    try {
      const events = await sessionQuery.listEvents(id)
      assistantEvents = Array.isArray(events) ? events.filter((event) => event?.type === 'assistant/message').length : 0
    } catch (error) {
      return {
        status: 'warn',
        evidence: `module-d=unavailable(${usage.ok ? 'no-result' : usage.code}) events=failed(${describeError(error)})`,
        details: { source: null },
      }
    }
    return {
      status: assistantEvents > 0 ? 'ok' : 'warn',
      evidence: `module-d=unavailable(${usage.ok ? 'no-result' : usage.code}) rawEvents=assistant-message:${assistantEvents} /usage-fields=requires-event-data`,
      details: { source: 'sessionQuery-events', assistantEvents },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkSettings() {
    const settings = service('settings')
    if (settings === undefined || typeof settings?.describe !== 'function') {
      return { status: 'unknown', evidence: 'settings.describe=unavailable', details: { count: null } }
    }
    // RED LINE: the option removes every secret field. Without it `describe()`
    // returns plaintext API keys, so the value must never reach evidence,
    // details, the report, or the audit log.
    const descriptors = settings.describe({ redactSecrets: true })
    const rows = Array.isArray(descriptors) ? descriptors : []
    let secretFields = 0
    for (const row of rows) {
      if (Array.isArray(row?.secrets)) secretFields += row.secrets.length
    }
    return {
      status: rows.length > 0 ? 'ok' : 'warn',
      evidence: `settings.descriptors=${rows.length} redacted=true secretFields=${secretFields}`,
      details: {
        count: rows.length,
        redacted: true,
        secretFields,
        namespaces: rows.slice(0, 60).map((row) => String(row?.ns ?? '')),
      },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkCredentials() {
    const credentials = service('credentials')
    if (credentials === undefined || typeof credentials?.listRecords !== 'function') {
      return { status: 'unknown', evidence: 'credentials.listRecords=unavailable', details: { count: null } }
    }
    // RED LINE: `resolve()` / `readRecord()` return plaintext secrets and are
    // never called here. Only `listRecords()` / `describeRecord()` are safe.
    const records = await credentials.listRecords()
    const rows = Array.isArray(records) ? records : []
    const sample = rows.slice(0, 40)
    const described = []
    if (typeof credentials?.describeRecord === 'function') {
      for (const record of sample) {
        try {
          const info = await credentials.describeRecord(record?.key)
          described.push({
            key: String(record?.key ?? ''),
            kind: String(record?.kind ?? 'unknown'),
            configured: isObject(info) ? info.configured === true : null,
            writable: isObject(info) ? info.writable === true : null,
          })
        } catch {
          described.push({ key: String(record?.key ?? ''), kind: String(record?.kind ?? 'unknown'), configured: null, writable: null })
        }
      }
    }
    const kinds = {}
    for (const record of rows) {
      const kind = String(record?.kind ?? 'unknown')
      kinds[kind] = (kinds[kind] ?? 0) + 1
    }
    return {
      status: 'ok',
      evidence: `credentials.records=${rows.length} kinds=${Object.entries(kinds).map(([kind, count]) => `${kind}:${count}`).join(',') || 'none'} values=never-read`,
      details: { count: rows.length, kinds, records: described },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkConfigEditor() {
    const configEditor = service('configEditor')
    if (configEditor === undefined || typeof configEditor?.entries !== 'function') {
      return { status: 'unknown', evidence: 'configEditor.entries=unavailable', details: { count: null } }
    }
    const entries = configEditor.entries()
    const rows = Array.isArray(entries) ? entries : []
    const ids = rows.slice(0, 40).map((entry) => String(entry?.options?.id ?? entry?.id ?? ''))
    return {
      status: rows.length > 0 ? 'ok' : 'warn',
      evidence: `configEditor.rows=${rows.length} documentPath=${typeof configEditor.documentPath === 'string' ? redact(configEditor.documentPath, 200) : 'unknown'}`,
      details: { count: rows.length, ids },
    }
  }

  /** @returns {Promise<Array<{ name: string, dir: string, exists: boolean, isDirectory: boolean }>>} */
  async function layoutState() {
    const paths = storage.paths
    const dirs = [
      { name: 'root', dir: paths.root },
      { name: 'backups', dir: paths.backups },
      { name: 'templates', dir: paths.templates },
      { name: 'cache', dir: paths.cache },
      { name: 'tmp', dir: paths.tmp },
    ]
    const out = []
    for (const entry of dirs) {
      const stat = await statSafe(entry.dir)
      out.push({ name: entry.name, dir: entry.dir, exists: stat !== null, isDirectory: stat !== null && stat.isFile !== true })
    }
    return out
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkStorageLayout() {
    const dirs = await layoutState()
    const missing = dirs.filter((dir) => !dir.exists)
    const wrongType = dirs.filter((dir) => dir.exists && !dir.isDirectory)
    const status = missing.length > 0 || wrongType.length > 0 ? 'error' : 'ok'
    return {
      status,
      evidence: `root=${storage.root} dirs=${dirs.length} missing=${missing.length > 0 ? missing.map((dir) => dir.name).join(',') : 'none'} notDirectory=${wrongType.length > 0 ? wrongType.map((dir) => dir.name).join(',') : 'none'}`,
      details: { dirs },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkStorageWrite() {
    const file = path.join(storage.paths.tmp, `probe-${process.pid}-${Date.now()}.txt`)
    const payload = `acc-diagnostics ${nowIso()}`
    try {
      await writeFileAtomic(file, payload)
      const read = await readTextSafe(file)
      await removeFileSafe(file)
      if (!read.exists || read.text !== payload) {
        return { status: 'error', evidence: `self-write=read-back-mismatch path=${file}`, details: { probe: file } }
      }
      return {
        status: 'ok',
        evidence: `self-write=ok bytes=${Buffer.byteLength(payload, 'utf8')} path=tmp（已写入并删除临时文件）`,
        details: { probe: 'tmp' },
      }
    } catch (error) {
      await removeFileSafe(file).catch(() => {})
      return { status: 'error', evidence: `self-write=failed ${describeError(error)}`, details: { error: describeError(error) } }
    }
  }

  /** @returns {Promise<Record<string, any>>} the raw state document facts */
  async function stateFacts() {
    const file = storage.paths.state
    const read = await readTextSafe(file)
    if (!read.exists) return { exists: false, corrupt: false, version: null, bytes: 0, missingFields: [], tooNew: false }
    try {
      const parsed = JSON.parse(read.text)
      if (!isObject(parsed)) return { exists: true, corrupt: true, version: null, bytes: read.bytes, missingFields: [], tooNew: false }
      const version = typeof parsed.version === 'number' ? parsed.version : null
      const missingFields = ['settings', 'agents', 'templates'].filter((field) => !isObject(parsed[field]))
      return {
        exists: true,
        corrupt: false,
        version,
        bytes: read.bytes,
        missingFields,
        tooNew: version !== null && version > STATE_VERSION,
      }
    } catch {
      return { exists: true, corrupt: true, version: null, bytes: read.bytes, missingFields: [], tooNew: false }
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkStorageState() {
    const facts = await stateFacts()
    if (!facts.exists) {
      return {
        status: 'ok',
        evidence: 'state.json=absent（首次写入时创建，当前无损坏）',
        details: { ...facts, readOnly: false },
      }
    }
    if (facts.corrupt) {
      return {
        status: 'error',
        evidence: `state.json=corrupt bytes=${facts.bytes}（可安全修复：隔离损坏文件并重建默认文档）`,
        fixable: true,
        details: { ...facts, readOnly: true },
      }
    }
    if (facts.tooNew) {
      return {
        status: 'error',
        evidence: `state.json version=${facts.version} > supported=${STATE_VERSION} readOnly=true`,
        fixable: false,
        details: { ...facts, readOnly: true, action: '升级插件或恢复兼容备份' },
      }
    }
    if (facts.version === null || facts.missingFields.length > 0) {
      return {
        status: 'warn',
        evidence: `state.json version=${facts.version ?? 'missing'} missingFields=${facts.missingFields.join(',') || 'none'} bytes=${facts.bytes}`,
        fixable: true,
        details: { ...facts, readOnly: false },
      }
    }
    return {
      status: 'ok',
      evidence: `state.json version=${facts.version} bytes=${facts.bytes}`,
      details: { ...facts, readOnly: false },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkStorageTmp() {
    const entries = await listDirSafe(storage.paths.tmp)
    const now = Date.now()
    const stale = entries.filter((entry) => now - entry.mtimeMs > TMP_STALE_MS)
    const oldest = entries.reduce((min, entry) => Math.min(min, entry.mtimeMs), now)
    const status = stale.length > 0 ? 'warn' : 'ok'
    return {
      status,
      evidence: `tmp.entries=${entries.length} stale=${stale.length} oldestAgeSec=${entries.length === 0 ? 0 : Math.round((now - oldest) / 1000)}`,
      details: {
        entries: entries.length,
        stale: stale.length,
        names: entries.slice(0, 20).map((entry) => entry.name),
      },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkStorageDocuments() {
    const auditSize = await statSafe(storage.paths.audit)
    const ledger = await readTextSafe(storage.paths.ledger)
    let ledgerCorrupt = false
    let ledgerVersion = null
    if (ledger.exists) {
      try {
        const parsed = JSON.parse(ledger.text)
        ledgerVersion = isObject(parsed) && typeof parsed.version === 'number' ? parsed.version : null
        if (!isObject(parsed)) ledgerCorrupt = true
      } catch {
        ledgerCorrupt = true
      }
    }
    let backups = null
    try {
      backups = await storage.countBackups()
    } catch {
      backups = null
    }
    const auditBytes = auditSize === null ? 0 : auditSize.size
    const auditBig = auditBytes > AUDIT_MAX_BYTES
    const status = ledgerCorrupt ? 'error' : auditBig ? 'warn' : 'ok'
    return {
      status,
      evidence: `audit.bytes=${auditBytes} audit.rotationThreshold=${AUDIT_MAX_BYTES} ledger=${ledger.exists ? `version=${ledgerVersion ?? 'missing'}${ledgerCorrupt ? ' corrupt' : ''}` : 'absent'} backups=${backups === null ? 'unreadable' : backups}`,
      details: { auditBytes, ledgerCorrupt, ledgerVersion, backups },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkPermissionTier() {
    const presets = service('permissionPresets')
    const shell = service('shell')
    const approval = service('approval')
    const facts = []
    let catalog = null
    if (presets !== undefined && typeof presets?.catalog === 'function') {
      try {
        const value = presets.catalog()
        catalog = isObject(value) ? value : null
        if (catalog !== null) facts.push(`presets=${Array.isArray(catalog.options) ? catalog.options.length : 0} default=${String(catalog.defaultPreset ?? 'unknown')}`)
      } catch (error) {
        facts.push(`presets=failed(${describeError(error)})`)
      }
    }
    let sandboxMode = null
    if (shell !== undefined) {
      try {
        sandboxMode = typeof shell.sandboxMode === 'string' ? shell.sandboxMode : null
        facts.push(`sandbox=${sandboxMode ?? 'unsandboxed'}`)
      } catch (error) {
        facts.push(`sandbox=failed(${describeError(error)})`)
      }
    }
    let approvalPolicy = null
    if (approval !== undefined && isObject(approval.config)) {
      approvalPolicy = typeof approval.config.policy === 'string' ? approval.config.policy : null
      facts.push(`approval=${approvalPolicy ?? 'unknown'}`)
    }
    const state = await stateFacts()
    const readOnly = state.tooNew === true
    facts.push(`readOnly=${readOnly}${state.tooNew ? '(state-version-too-new)' : ''}`)
    const status = facts.length >= 3 ? 'ok' : facts.length >= 1 ? 'warn' : 'unknown'
    return {
      status,
      evidence: facts.join(' ').slice(0, 600),
      details: {
        tier: catalog === null ? null : String(catalog.defaultPreset ?? ''),
        presetCount: catalog === null || !Array.isArray(catalog.options) ? null : catalog.options.length,
        sandboxMode,
        approvalPolicy,
        readOnly,
      },
    }
  }

  /** @returns {Promise<Record<string, any>>} */
  async function checkPermissionEgress() {
    // No host service exposes a network policy, and diagnostics must not make
    // network requests of its own, so the honest answer is "unknown" plus the
    // context that is readable without egress.
    const shell = service('shell')
    let sandboxMode = null
    try {
      sandboxMode = shell !== undefined && typeof shell.sandboxMode === 'string' ? shell.sandboxMode : null
    } catch {
      sandboxMode = null
    }
    const proxy = typeof process.env.HTTPS_PROXY === 'string' || typeof process.env.HTTP_PROXY === 'string' ? 'set' : 'unset'
    return {
      status: 'unknown',
      evidence: `probe=not-attempted（诊断不发起网络请求） sandbox=${sandboxMode ?? 'unknown'} proxyEnv=${proxy}`,
      details: { probed: false, sandboxMode, proxyEnv: proxy },
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Safe repairs (plugin-owned storage only)                                  */
  /* ------------------------------------------------------------------------ */

  /** Rebuild the load-bearing directories under the plugin home. */
  async function fixLayout() {
    const before = await layoutState()
    await storage.ensureLayout()
    const after = await layoutState()
    return {
      action: 'ensureLayout',
      detail: `recreated=${after.filter((dir) => dir.exists && dir.isDirectory).length}/${after.length}`,
      before: before.map((dir) => dir.name).join(','),
      after: after.map((dir) => (dir.exists && dir.isDirectory ? dir.name : `!${dir.name}`)).join(','),
    }
  }

  /** Rebuild a corrupt/partial state document; never touches a newer schema. */
  async function fixState() {
    const facts = await stateFacts()
    if (facts.tooNew) {
      throw unsupported('state.json 版本高于本插件支持，已切换只读模式，不能自动修复', { hint: `version=${facts.version}` })
    }
    if (!facts.exists) return { action: 'none', detail: 'state.json 不存在，无需修复' }
    const quarantined = facts.corrupt
    // readState quarantines a corrupt document to `<name>.corrupt.<ts>` and
    // returns defaults; updateState then writes the normalized document.
    const state = await storage.readState()
    await storage.updateState((draft) => draft)
    return {
      action: quarantined ? 'quarantine-and-rebuild' : 'normalize',
      detail: `state.json rebuilt version=${state.version}`,
      before: facts.corrupt ? 'corrupt' : `version=${facts.version ?? 'missing'}`,
      after: `version=${state.version}`,
    }
  }

  /** Delete stale atomic-write leftovers from the plugin's own tmp area. */
  async function fixTmp() {
    const entries = await listDirSafe(storage.paths.tmp)
    await storage.clearTmp()
    return {
      action: 'clearTmp',
      detail: `removed=${entries.length}`,
      before: `entries=${entries.length}`,
      after: 'entries=0',
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Probe table                                                               */
  /* ------------------------------------------------------------------------ */

  /**
   * Static per-probe metadata. `impact` and `action` are the canonical Chinese
   * text used by the exported report and as the API fallback; the client
   * prefers its own dictionaries for the same ids.
   */
  const CHECKS = [
    {
      id: 'host.identity', group: 'host', title: '宿主身份', run: checkIdentity, fixable: false,
      impact: '无法确认 DSH 版本/平台/Profile 时，其它结论的可比性下降。',
      action: '检查 DSH_INSTALL_DIR 与启动参数；只读项，无需修复。',
    },
    {
      id: 'host.plugins', group: 'host', title: '插件加载', run: checkPlugins, fixable: false,
      impact: '有加载失败的插件时，相关工具/命令不可用；禁用行不一定是故障。',
      action: '查看失败行的 diagnostic（本页证据列）；按该插件文档修复或禁用。',
    },
    {
      id: 'capabilities.summary', group: 'capabilities', title: '依赖的宿主能力', run: checkCapabilities, fixable: false,
      impact: '能力缺失时对应模块自动降级为 PARTIAL/BLOCKED，相关页面显示原因而不是假数据。',
      action: '在 profile 配置中补上缺失能力对应的插件行；只读项。',
    },
    {
      id: 'presets.roster', group: 'presets', title: 'Agent 预设', run: checkPresets, fixable: false,
      impact: '预设不可枚举时无法切换/审阅预设组合，默认模型解析可能失败。',
      action: '检查 dsh-agent-preset 相关行是否启用；broken 项按提示修复定义。',
    },
    {
      id: 'instructions.chain', group: 'instructions', title: '指令链可读性与预算', run: checkInstructions, fixable: false,
      impact: '指令文件读不到或超出预算时，较宽的文件会被省略、最具体的被截断，Agent 行为与预期不一致。',
      action: '确认文件权限与路径；超预算时拆分 AGENTS.md 或提高预算。',
    },
    {
      id: 'instructions.health', group: 'instructions', title: 'AGENTS.md 健康', run: checkAgentsHealth, fixable: false,
      impact: '确定性问题（空文件、未闭合围栏、重复规则、超预算）会让指令被误解析或失效。',
      action: '打开「AGENTS.md」页按行号定位并修复；疑似冲突需人工确认。',
    },
    {
      id: 'tools.registry', group: 'tools', title: '工具注册', run: checkTools, fixable: false,
      impact: '工具不可枚举时无法核对清单；重名会导致注册冲突与调用歧义。',
      action: '检查工具插件加载顺序与命名；只读项。',
    },
    {
      id: 'sessions.list', group: 'sessions', title: '会话可列', run: checkSessionsList, fixable: false,
      impact: '无法列出会话时，会话/统计模块降级，归档与谱系功能不可用。',
      action: '检查 sessionQuery 与其 backend 是否加载；只读项。',
    },
    {
      id: 'sessions.detail', group: 'sessions', title: '会话详情可读', run: checkSessionsDetail, fixable: false,
      impact: '读不到事件/标题时，会话详情、用量回放与诊断项都只能显示元数据。',
      action: '检查会话日志是否损坏（SessionQueryCorruptSession）或格式版本是否受支持。',
    },
    {
      id: 'sessions.search', group: 'sessions', title: '会话搜索', run: checkSessionsSearch, fixable: false,
      impact: '全文搜索被部署禁用时，搜索降级为客户端过滤（标题/类型），结果范围有限。',
      action: '如需搜索，把 session-query 的 openAt 改为 startup；否则接受降级。',
    },
    {
      id: 'sessions.archive', group: 'sessions', title: '会话归档接口', run: checkSessionsArchive, fixable: false,
      impact: '缺少归档原语时，会话页隐藏归档入口（不会伪造成功）。',
      action: '启用 workspace 归档相关插件行；只读项。',
    },
    {
      id: 'usage.interface', group: 'usage', title: '统计接口', run: checkUsage, fixable: false,
      impact: '统计不可用时用量页显示「不可用 + 原因」，不会显示 0 冒充数据。',
      action: '启用统计模块或确认助手消息事件可读；只读项。',
    },
    {
      id: 'settings.descriptors', group: 'config', title: '设置描述', run: checkSettings, fixable: false,
      impact: '设置描述不可读时，Agent 信息/配置类页面只能显示只读来源。',
      action: '检查 settings 与 configEditor 行是否启用；只读项。',
    },
    {
      id: 'credentials.metadata', group: 'config', title: '凭据元数据', run: checkCredentials, fixable: false,
      impact: '凭据记录不可枚举时，无法给出「哪些凭据已配置」的提示（本插件永不读取凭据值）。',
      action: '检查 credentials 服务是否加载；只读项。',
    },
    {
      id: 'config.editor', group: 'config', title: '配置编辑器', run: checkConfigEditor, fixable: false,
      impact: '配置行不可枚举时，配置导入/差异功能降级为只读导出。',
      action: '检查 configEditor 行是否启用；只读项。',
    },
    {
      id: 'storage.layout', group: 'storage', title: '自有存储目录', run: checkStorageLayout, fixable: true, fix: fixLayout,
      impact: '目录缺失或类型错误时，所有持久化（备份/模板/状态/台账）都会失败。',
      action: '安全修复：重建自有目录结构（仅插件自有目录）。',
    },
    {
      id: 'storage.write', group: 'storage', title: '自有存储可写', run: checkStorageWrite, fixable: false,
      impact: '不能写入时，保存、备份、模板与审计全部不可用。',
      action: '检查磁盘空间与目录权限（0o700/0o600）。',
    },
    {
      id: 'storage.state', group: 'storage', title: 'state.json 完整性', run: checkStorageState, fixable: true, fix: fixState,
      impact: '状态文档损坏会让设置/忽略项丢失；版本过高时切换只读模式。',
      action: '安全修复：隔离损坏文件并重建默认文档；版本过高只能升级插件或恢复备份。',
    },
    {
      id: 'storage.tmp', group: 'storage', title: '临时文件残留', run: checkStorageTmp, fixable: true, fix: fixTmp,
      impact: '残留的原子写临时文件不损坏数据，但会占用空间并干扰排障。',
      action: '安全修复：清理自有 tmp 目录。',
    },
    {
      id: 'storage.documents', group: 'storage', title: '审计与台账文档', run: checkStorageDocuments, fixable: false,
      impact: '审计过大时将在下次写入时轮转；台账损坏会让统计回放从头重建。',
      action: '在「用量」页触发一次重算；审计按设计自动轮转。',
    },
    {
      id: 'permission.tier', group: 'permission', title: '权限档位', run: checkPermissionTier, fixable: false,
      impact: '档位不可读时，无法判断当前是只读还是可写，破坏性操作应更保守。',
      action: '检查 permissionPresets/shell/approval 是否加载；只读项。',
    },
    {
      id: 'permission.egress', group: 'permission', title: '出网能力', run: checkPermissionEgress, fixable: false,
      impact: '无法确认出网时，依赖网络的功能（余额/更新）应视为不可用而不是失败。',
      action: '如需确认，在宿主机侧测试网络；诊断不发起任何网络请求。',
    },
  ]
  /** @type {Map<string, Record<string, any>>} */
  const CHECK_BY_ID = new Map(CHECKS.map((spec) => [spec.id, spec]))

  /**
   * Run one probe, converting an unexpected throw into an `unknown` item so a
   * single broken probe never fails the whole report.
   * @param {Record<string, any>} spec
   */
  async function runProbe(spec) {
    let result
    try {
      result = await spec.run()
    } catch (error) {
      result = { status: 'unknown', evidence: `probe-failed: ${describeError(error)}` }
    }
    const status = ['ok', 'warn', 'error', 'unknown'].includes(result?.status) ? result.status : 'unknown'
    const fixable = typeof result?.fixable === 'boolean'
      ? result.fixable
      : spec.fix !== undefined && status !== 'ok' && status !== 'unknown'
    return {
      id: spec.id,
      group: spec.group,
      title: spec.title,
      status,
      evidence: redact(typeof result?.evidence === 'string' ? result.evidence : '', 600),
      impact: spec.impact,
      action: typeof result?.action === 'string' ? result.action : spec.action,
      fixable: fixable === true && spec.fix !== undefined,
      details: isObject(result?.details) ? result.details : null,
    }
  }

  /** @param {ReadonlyArray<Record<string, any>>} items */
  function summarize(items) {
    const counts = { ok: 0, warn: 0, error: 0, unknown: 0 }
    for (const item of items) counts[item.status] += 1
    const groups = {}
    for (const item of items) {
      const group = groups[item.group] ?? { group: item.group, total: 0, ok: 0, warn: 0, error: 0, unknown: 0 }
      group.total += 1
      group[item.status] += 1
      groups[item.group] = group
    }
    const sorted = [...items].filter((item) => item.status !== 'ok').sort((left, right) => RANK[right.status] - RANK[left.status])
    const worst = sorted[0] ?? null
    return {
      available: true,
      total: items.length,
      ok: counts.ok,
      warn: counts.warn,
      error: counts.error,
      unknown: counts.unknown,
      fixable: items.filter((item) => item.fixable).length,
      worst: worst === null ? null : { id: worst.id, status: worst.status, evidence: worst.evidence },
      groups: Object.values(groups),
    }
  }

  /**
   * One fresh pass. The cache decision lives in {@link reportFor}; repairs and
   * exports call this directly so they always observe the current state.
   * @param {{ group?: string }} filter
   */
  async function runAll(filter = {}) {
    const specs = filter.group === undefined ? CHECKS : CHECKS.filter((spec) => spec.group === filter.group)
    const items = []
    for (const spec of specs) items.push(await runProbe(spec))
    return {
      generatedAt: nowIso(),
      environment: await environment(),
      summary: summarize(items),
      items,
    }
  }

  /**
   * Cached full pass. A hit returns the stored document decorated with
   * `cached`/`cacheAgeMs` plus the cache counters; `refresh:true` recomputes.
   * @param {{ group?: string }} filter
   * @param {boolean} refresh
   */
  async function reportFor(filter, refresh) {
    const resolved = await reportCache.resolve(reportKey(filter.group), () => runAll(filter), { force: refresh })
    // A forced full pass made an older overview summary stale even while its
    // five-minute TTL has not elapsed: drop it so the next read re-derives.
    if (refresh === true && filter.group === undefined) summaryCache.clear()
    const report = withCacheMeta(resolved)
    report.cache = cacheStats()
    return report
  }

  /**
   * Overview counts, derived from a cached pass and kept for five minutes.
   * @param {boolean} refresh
   */
  async function summaryValue(refresh) {
    const resolved = await summaryCache.resolve('diagnostics.summary', async () => {
      const report = await reportCache.resolve(reportKey(undefined), () => runAll({}), { force: refresh })
      return { summary: report.value.summary, generatedAt: report.value.generatedAt }
    }, { force: refresh })
    const value = resolved.value
    return {
      ...value.summary,
      generatedAt: value.generatedAt,
      cached: resolved.cached === true,
      cacheAgeMs: Math.max(0, Math.trunc(resolved.ageMs)),
    }
  }

  /** @param {{ group?: string }} [filter] */
  function runFilter(params) {
    const group = typeof params?.group === 'string' && params.group.length > 0 ? params.group : undefined
    if (group !== undefined && !CHECKS.some((spec) => spec.group === group)) throw badRequest(`未知分组：${group}`)
    return { group }
  }

  /** @param {Record<string, any>} report */
  function renderMarkdown(report) {
    const environment = report.environment
    const summary = report.summary
    const lines = []
    lines.push('# DSH Agent Control Center · 系统诊断报告')
    lines.push('')
    lines.push(`生成时间：${report.generatedAt}`)
    lines.push(`结论：error=${summary.error} warn=${summary.warn} unknown=${summary.unknown} ok=${summary.ok}（共 ${summary.total} 项）`)
    lines.push('')
    lines.push('## 环境指纹')
    lines.push('')
    lines.push('| 项 | 值 |')
    lines.push('| --- | --- |')
    for (const [label, value] of [
      ['插件版本', environment.pluginVersion],
      ['DSH 版本', environment.dshVersion === null ? `未知（${environment.dshVersionSource}）` : environment.dshVersion],
      ['Node', environment.node],
      ['平台', environment.platform],
      ['Profile', environment.profile],
      ['工作目录', environment.cwd],
      ['DSH_HOME', environment.dshHome],
      ['数据目录', environment.storageRoot],
      ['PID', String(environment.pid)],
      ['已运行', `${environment.uptimeSeconds} 秒`],
    ]) lines.push(`| ${label} | ${String(value ?? '未知').replace(/\|/g, '\\|')} |`)
    lines.push('')
    lines.push('## 结论摘要')
    lines.push('')
    if (summary.worst === null) lines.push('全部检查通过（没有 warn/error/unknown）。')
    else lines.push(`最严重项：\`${summary.worst.id}\`（${summary.worst.status}）— ${summary.worst.evidence}`)
    lines.push('')
    lines.push('| 分组 | 总数 | ok | warn | error | unknown |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const group of summary.groups) lines.push(`| ${group.group} | ${group.total} | ${group.ok} | ${group.warn} | ${group.error} | ${group.unknown} |`)
    lines.push('')
    lines.push('## 逐项结论')
    lines.push('')
    for (const group of summary.groups) {
      lines.push(`### 分组：${group.group}`)
      lines.push('')
      for (const item of report.items.filter((entry) => entry.group === group.group)) {
        lines.push(`#### [${item.status}] ${item.id} · ${item.title}`)
        lines.push('')
        lines.push(`- 证据：${item.evidence.length > 0 ? item.evidence : '（无）'}`)
        lines.push(`- 影响：${item.impact}`)
        lines.push(`- 建议：${item.action}`)
        lines.push(`- 可安全修复：${item.fixable ? '是' : '否'}`)
        lines.push('')
      }
    }
    lines.push('---')
    lines.push('')
    lines.push('本报告只包含状态、计数、路径与错误码；不含文件正文、会话内容或凭据值。')
    lines.push('')
    return lines.join('\n')
  }

  /** @returns {string} */
  /**
   * The prompt is assembled from this run's own evidence, never from a fixed
   * body: sections that have nothing to say are omitted, and the question line
   * follows the most severe failing group.
   */

  /**
   * Values that describe this deployment without naming a secret or a path the
   * user would not paste. Only fields whose current value differs from the
   * default are printed, so the prompt stays small on a stock deployment.
   */
  const PROMPT_CONFIG_FIELDS = Object.freeze([
    'enabled', 'exposeDelete', 'maxBackups', 'usageRetentionDays',
    'quotaAutoDetect', 'quotaDetectLocalLogins',
    'usageBuiltinPrices', 'aiAnalysisEnabled',
  ])

  /** Group headings, so a pasted prompt reads like a report and not a dump. */
  const PROMPT_GROUP_LABELS = Object.freeze({
    host: '宿主',
    capabilities: '宿主能力',
    storage: '存储',
    config: '配置',
    instructions: '指令链',
    tools: '工具',
    sessions: '会话',
    usage: '用量统计',
    presets: 'Agent 预设',
    permission: '权限',
  })

  /** Replace the absolute home prefix with `~` so a pasted prompt carries no full path. */
  function shortenHome(text) {
    const home = typeof core.config.dshHome === 'string' ? core.config.dshHome : null
    if (home === null || home.length < 4) return text
    const prefix = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return text.replace(new RegExp(prefix, 'g'), '~')
  }

  /**
   * Redact secrets and shorten the home prefix, counting what was replaced so
   * the panel can tell the user how much of the prompt was altered.
   */
  function safe(text, max = 200) {
    const source = String(text ?? '')
    const redactedText = redact(source, 4096)
    const shortened = shortenHome(redactedText)
    const secrets = (redactedText.match(/\[redacted\]/g) ?? []).length
    const homes = shortened === redactedText ? 0 : 1
    return { text: shortened.slice(0, max), redactions: secrets + homes }
  }

  /** Config lines that differ from the shipped defaults. */
  function configDiff() {
    const rows = []
    for (const key of PROMPT_CONFIG_FIELDS) {
      if (!Object.hasOwn(CONFIG_DEFAULTS, key)) continue
      const actual = core.config?.[key]
      const fallback = CONFIG_DEFAULTS[key]
      if (actual === undefined) continue
      if (actual === fallback) continue
      if (Array.isArray(actual) && Array.isArray(fallback) && actual.length === fallback.length) continue
      const shown = Array.isArray(actual) ? `${actual.length} 项` : String(actual)
      rows.push(`${key}=${shown}`)
    }
    return rows
  }

  /** Audit records from the last day, newest first, redacted. */
  async function recentAudit(limit = 10) {
    const auditPath = core.storage?.paths?.audit
    if (typeof auditPath !== 'string') return []
    let text
    try {
      text = await readFile(auditPath, 'utf8')
    } catch {
      return []
    }
    const cutoff = Date.now() - 24 * 3600 * 1000
    const rows = []
    for (const line of text.split('\n')) {
      if (line.length === 0 || rows.length >= limit) continue
      let record
      try {
        record = JSON.parse(line)
      } catch {
        continue
      }
      if (!isObject(record) || typeof record.ts !== 'string') continue
      const ts = Date.parse(record.ts)
      if (!Number.isFinite(ts) || ts < cutoff || ts > Date.now() + 60_000) continue
      rows.push({
        ts: record.ts,
        op: safe(record.op, 60).text,
        result: safe(record.result, 20).text,
        target: safe(record.target ?? '', 80).text,
      })
    }
    return rows.slice(-limit).reverse()
  }

  /** The question line: follows the worst failing group, or asks for a review. */
  function promptQuestion(summary, groups) {
    if (summary.error > 0) {
      const group = groups[0]?.group
      const label = PROMPT_GROUP_LABELS[group] ?? group ?? ''
      return `我的 DSH 部署在「${label}」上出现 error 级故障，请帮我判断根因并给出可执行的修复步骤`
    }
    if (summary.warn > 0) return '我的 DSH 部署有若干 warn 级风险项，请帮我判断哪些需要立刻处理'
    if (summary.unknown > 0) return '我的 DSH 部署有探测不到状态的项，请帮我判断它们是否影响使用'
    return '我的 DSH 部署当前没有异常，请帮我确认还需要额外检查什么'
  }

  /** One markdown line per failing item, evidence already redacted by runProbe. */
  function promptItemLine(item) {
    const label = PROMPT_GROUP_LABELS[item.group] ?? item.group
    const evidence = safe(item.evidence ?? '', 200).text
    const action = typeof item.action === 'string' && item.action.length > 0 ? safe(item.action, 120).text : ''
    return `- [${item.status}] ${item.title}（${label}）：${evidence}${action.length > 0 ? `　→ 建议：${action}` : ''}`
  }

  /**
   * Build the whole prompt. Order matters: the error-first instruction, then
   * environment, then only the groups that failed, then conditional notes.
   * @param {Record<string, any>} report
   * @param {Record<string, any>} environment
   * @param {string | null} override
   * @param {number} [maxBytes] ceiling for the anomaly list; the fixed sections
   *   (role, environment, config, questions) are never cut because they carry
   *   the instruction itself
   * @returns {Promise<{ text: string, bytes: number, items: Record<string, number>, included: string[], truncated: number, redactions: number }>}
   */
  async function buildPrompt(report, environment, override, maxBytes = PROMPT_MAX_BYTES) {
    const anomalies = report.items.filter((item) => item.status !== 'ok')
    /** @type {string[]} ids of the anomaly lines actually written to the prompt. */
    const includedIds = []
    const counts = { ok: 0, warn: 0, error: 0, unknown: 0 }
    for (const item of report.items) counts[item.status] = (counts[item.status] ?? 0) + 1
    const summary = { ...counts, total: report.items.length }

    const groups = []
    for (const item of anomalies) {
      const found = groups.find((entry) => entry.group === item.group)
      if (found === undefined) groups.push({ group: item.group, items: [item] })
      else found.items.push(item)
    }
    groups.sort((left, right) => RANK[right.items[0].status] - RANK[left.items[0].status])

    const questionSource = override !== null && override.trim().length > 0 ? safe(override, 300) : null
    const questionLine = questionSource !== null ? questionSource.text.trim() : promptQuestion(summary, groups)
    let redactions = questionSource === null ? 0 : questionSource.redactions

    const version = environment.dshVersion === null ? `未知（${environment.dshVersionSource}）` : environment.dshVersion
    const uptime = Math.max(0, Math.round(Number(environment.uptimeSeconds) || 0))
    const uptimeText = uptime >= 3600 ? `${Math.floor(uptime / 3600)}h${Math.floor((uptime % 3600) / 60)}m` : `${Math.floor(uptime / 60)}m`
    const cwd = safe(environment.cwd ?? '未知', 120)

    const head = [
      '你是 DeepSeek Harness（DSH）的排障助手。下面是我这台机器的实时诊断快照，',
      '请据此判断问题根因。只依据我给的信息推断，不要臆测没有出现的字段。',
      '',
      '## 我的问题',
      questionLine,
      '',
      '## 环境',
      `插件 ${safe(environment.pluginVersion, 40).text} · DSH ${safe(version, 40).text} · Node ${safe(environment.node, 20).text} · ${safe(environment.platform, 20).text} · profile ${safe(environment.profile ?? '未知', 20).text} · 已运行 ${uptimeText} · 工作目录 ${cwd.text}`,
      '',
    ]
    redactions += cwd.redactions
    if (summary.error > 0) head.push('**优先看 error 项；warn 可以稍后处理。**', '')
    else if (summary.warn > 0) head.push('**没有 error，以下为风险项与不确定项。**', '')

    // Notes describe the run, not the printed list, so they can be built before
    // the anomaly block is fitted into the remaining budget.
    const notes = []
    const fixable = anomalies.filter((item) => item.fixable === true)
    if (fixable.length > 0) notes.push(`其中 ${fixable.length} 项可在诊断页一键修复（${fixable.map((item) => item.id).join('、')}），请先判断是否该修，不要建议我手改文件。`)
    if (anomalies.some((item) => item.group === 'storage')) notes.push(`数据目录：${safe(environment.storageRoot ?? '未知', 120).text}；账本、状态与备份都在这里，任何操作前先备份。`)
    if (anomalies.some((item) => item.group === 'capabilities')) notes.push(`宿主版本 ${safe(version, 40).text}；若提示某服务未提供，请按该版本的真实接口作答，不要建议调用不存在的 API。`)
    if (environment.dshVersion === null) notes.push('宿主版本读不到，请把版本差异也纳入判断。')

    const configured = configDiff()
    const tail = ['## 关键配置', configured.length === 0 ? '均为默认值。' : configured.map((row) => safe(row, 60).text).join(' · '), '']
    const audit = await recentAudit(10)
    if (audit.length > 0) {
      tail.push(`## 最近审计（${audit.length} 条，24 小时内）`)
      for (const record of audit) {
        tail.push(`- ${safe(record.ts, 30).text.slice(0, 19).replace('T', ' ')} ${record.op} ${record.result}${record.target.length > 0 ? ` ${record.target}` : ''}`)
      }
      tail.push('')
    }
    if (notes.length > 0) {
      tail.push('## 补充说明')
      for (const note of notes) tail.push(`- ${note}`)
      tail.push('')
    }
    tail.push('## 我需要你回答')
    tail.push('1. 最可能的根因是什么？')
    tail.push('2. 判断依据是哪几条（引用上面的异常项）？')
    tail.push('3. 我下一步该执行什么命令、检查什么文件？请给出可直接粘贴的命令。')
    tail.push('')

    // The fixed sections carry the instruction and are never cut; whatever is
    // left pays for anomaly lines, which are dropped lowest priority first.
    const fixedBytes = Buffer.byteLength([...head, '## 异常项', '目前没有 error / warn / unknown 项，所有探测均通过。', '', ...tail].join('\n'))
    const anomalyBudget = maxBytes - fixedBytes - PROMPT_RESERVE_BYTES
    let truncated = 0

    const block = []
    if (anomalies.length === 0) {
      block.push('## 异常项', '目前没有 error / warn / unknown 项，所有探测均通过。', '')
    } else {
      let used = 0
      for (const group of groups) {
        const heading = `## ${PROMPT_GROUP_LABELS[group.group] ?? group.group}（${group.items.length}）`
        const lines = []
        for (const item of group.items) {
          const line = promptItemLine(item)
          if (used + Buffer.byteLength(`${line}\n`) > anomalyBudget) {
            truncated += group.items.length - group.items.indexOf(item)
            break
          }
          used += Buffer.byteLength(`${line}\n`)
          lines.push(line)
          includedIds.push(item.id)
        }
        if (lines.length === 0) continue
        block.push(heading, ...lines, '')
      }
      if (truncated > 0) {
        block.push(`（已丢弃 ${truncated} 项：按 error → warn → unknown 优先级保留，避免超出 ${String(maxBytes)} 字节）`, '')
      }
      if (block.length === 0) block.push('## 异常项', '异常项过多，按优先级仍无法在预算内容纳，请缩小范围后重新生成。', '')
    }

    const text = [
      ...head,
      ...block,
      ...tail,
      `（本提示词由 DSH Agent Control Center 自动生成；长度上限 ${String(maxBytes)} 字节${truncated > 0 ? '，已丢弃部分低优先级项' : ''}）`,
    ].join('\n')

    return {
      text,
      bytes: Buffer.byteLength(text),
      items: summary,
      included: includedIds,
      truncated,
      redactions,
    }
  }

  function reportFilename(extension) {
    const stamp = nowIso().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
    return `acc-diagnostics-${stamp}.${extension}`
  }

  return {
    id: 'diagnostics',
    title: 'nav.diagnostics',
    order: 70,
    requires: [],
    /** Module defaults; a numeric `config.cacheTtlMs` overrides the pass lifetime. */
    cacheDefaults: Object.freeze({ cacheTtlMs: CACHE_TTL_MS, cacheSummaryTtlMs: SUMMARY_TTL_MS, cacheMaxEntries: CACHE_MAX_ENTRIES }),
    /** Cache instances, exposed for the performance tests and operator probes. */
    caches: { report: reportCache, summary: summaryCache },
    async init() {
      // Probe only; nothing is written before the user asks for a repair.
      await environment()
      if (resolveCacheTtlMs(core.config, 'diagnostics', CACHE_TTL_MS) <= 0 && resolveCacheTtlMs(core.config, 'diagnosticsSummary', SUMMARY_TTL_MS) <= 0) return
      // Warm the full pass after activation so the first page view is a cache
      // hit instead of a multi-second probe sweep. Failures only log.
      scheduleWarmup(async () => {
        try {
          await reportFor({}, false)
          await summaryValue(false)
        } catch (error) {
          try {
            core.log?.warn?.(`diagnostics prewarm failed: ${describeError(error)}`)
          } catch {
            // A logger failure must not turn into an unhandled rejection.
          }
        }
      })
    },
    probe: () => ({ state: 'FULL', detail: '' }),
    methods: {
      /** Full diagnostic pass. `group` narrows it to one group. */
      'diagnostics.run': async (params) => {
        const p = util.paramsObject(params)
        const filter = runFilter(p)
        return reportFor(filter, util.boolParam(p, 'refresh', false))
      },
      /**
       * A pasted-ready prompt for a second opinion. Read-only: it runs the same
       * probes, then assembles only what this run observed — a deployment with
       * nothing wrong gets no failure section at all.
       */
      'diagnostics.prompt': async (params) => {
        const p = util.paramsObject(params)
        const report = await reportFor({}, util.boolParam(p, 'refresh', false))
        const question = typeof p.question === 'string' && p.question.trim().length > 0 ? p.question : null
        const requested = Number(p.maxBytes)
        const maxBytes = Number.isFinite(requested) && requested >= 1024
          ? Math.min(PROMPT_MAX_BYTES, Math.max(PROMPT_MIN_BYTES, Math.trunc(requested)))
          : PROMPT_MAX_BYTES
        const built = await buildPrompt(report, report.environment, question, maxBytes)
        try {
          await storage.audit({ op: 'diagnostics.prompt', target: 'prompt', result: 'ok', detail: `items=${built.items.error + built.items.warn + built.items.unknown} bytes=${built.bytes}` })
        } catch {
          // Audit is best effort: the prompt itself is the product.
        }
        return {
          ...built,
          generatedAt: report.generatedAt,
          cached: report.cached === true,
        }
      },
      /**
       * Counts for the overview page. Reuses a recent pass and keeps its own
       * derived copy for five minutes so the overview does not probe on render.
       */
      'diagnostics.summary': async (params) => summaryValue(util.boolParam(util.paramsObject(params), 'refresh', false)),
      /** Export the complete report as Markdown text or a structured JSON document. */
      'diagnostics.export': async (params) => {
        const p = util.paramsObject(params)
        const format = strParam(p, 'format', { required: false, fallback: 'md', max: 8 })
        if (format !== 'md' && format !== 'json') throw badRequest('format 只能是 md 或 json')
        const filter = runFilter(p)
        const report = await runAll(filter)
        try {
          await storage.audit({ op: 'diagnostics.export', target: format, result: 'ok', detail: `items=${report.items.length}` })
        } catch {
          // Audit is best effort here: the report itself is the product.
        }
        if (format === 'json') {
          return {
            format: 'json',
            filename: reportFilename('json'),
            document: {
              schemaVersion: 1,
              reportKind: 'dsh-agent-control-center/diagnostics',
              generatedAt: report.generatedAt,
              environment: report.environment,
              summary: report.summary,
              items: report.items,
            },
          }
        }
        return { format: 'md', filename: reportFilename('md'), text: renderMarkdown(report) }
      },
      /**
       * Safe repair of one probe, then re-run of the same probe. Only
       * plugin-owned storage can be touched; host data is never modified.
       */
      'diagnostics.fix': async (params, context) => {
        if (context?.perm !== undefined && context.perm?.authenticated !== true) {
          throw forbidden('修复操作需要已认证的本地会话')
        }
        const p = util.paramsObject(params)
        const id = strParam(p, 'id', { max: 120 })
        const spec = CHECK_BY_ID.get(id)
        if (spec === undefined) throw notFound(`未知检查项：${id}`)
        if (typeof spec.fix !== 'function') {
          throw unsupported(`检查项 ${id} 不支持安全修复`, { hint: spec.action })
        }
        const before = await runProbe(spec)
        if (before.status === 'ok') {
          return { id, fixed: false, action: 'none', before, after: before, note: '该项当前已通过，无需修复' }
        }
        /** @type {Record<string, any>} */
        let applied
        try {
          applied = await spec.fix()
        } catch (error) {
          try {
            await storage.audit({ op: 'diagnostics.fix', target: id, result: 'failed', detail: describeError(error) })
          } catch {
            // ignore audit failure: the repair error is the answer
          }
          throw error
        }
        const after = await runProbe(spec)
        // A repair invalidates both cached documents, so the next run observes
        // the post-fix state instead of serving the pre-fix counts for the TTL.
        reportCache.clear()
        summaryCache.clear()
        const improved = RANK[after.status] < RANK[before.status]
        try {
          await storage.audit({ op: 'diagnostics.fix', target: id, result: improved ? 'ok' : 'partial', detail: `${before.status}->${after.status}` })
        } catch {
          // best effort
        }
        return {
          id,
          fixed: improved,
          action: applied.action,
          detail: applied.detail,
          before: { status: before.status, evidence: before.evidence },
          after: { status: after.status, evidence: after.evidence },
          recheckedAt: nowIso(),
        }
      },
    },
  }
}
