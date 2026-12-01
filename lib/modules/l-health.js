/**
 * L · Health — one read-only, evidence-backed answer about the four host facts a
 * control-center page cannot infer by itself:
 *
 *   - `pluginManager.listPlugins()`: which plugin rows the running profile
 *     owns, and why some rows cannot be changed through its patch;
 *   - `settings.describe({ redactSecrets: true })`: settings namespaces as
 *     metadata only (id, revision, auto-generate, user-value presence and secret
 *     key names). `schema`, `value`, `base` and `user` never leave the module;
 *   - a static text scan of the client bundles under
 *     `$DSH_HOME/profiles/<profile>/node_modules/`: literal `settings.section`
 *     registrations, plus duplicate ids across packages;
 *   - the compatibility verdict, preferring a live `core.compatibility.current()`
 *     and otherwise evaluating the same core/compat layer locally.
 *
 * Every method answers `{ available: true, ... }` or
 * `{ available: false, reason, hint }`; a missing or broken host service
 * degrades that one answer and never throws. The module performs no writes and
 * starts no command; the only network use is `health.origins` making one
 * explicit loopback probe per requested pair, never an external request. Scan bounds and the declared
 * limitations of the static scan are part of the response so a page can state
 * exactly what was proven.
 *
 * @module dsh-agent-control-center/modules/health
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { evaluateFallbackTrust } from '../core/http.js'

/** Module id, also the prefix of every method name. */
const MODULE_ID = 'health'
/** Navigation order: after diagnostics (70) and before templates (80). */
const MODULE_ORDER = 75
/** A plugin row list is small; the cap bounds a pathological host answer. */
const MAX_PLUGIN_ITEMS = 1000
/** One entry per load-breaking condition, bounded. */
const MAX_ANOMALIES = 200
/** Settings namespaces the browser can render; a profile has far fewer. */
const MAX_NAMESPACES = 200
/** Secret key names reported per namespace. */
const MAX_SECRET_KEYS = 20
/** Compatibility reasons copied from the verdict. */
const MAX_REASONS = 100
/** Files read by the static scan. */
const MAX_SCAN_FILES = 200
/** Largest client bundle the scan reads, in bytes. */
const MAX_BUNDLE_BYTES = 4 * 1024 * 1024
/** Total bytes read across bundles; a scan is a bounded, one-shot read. */
const MAX_TOTAL_BUNDLE_BYTES = 24 * 1024 * 1024
/** How far after `settings.section` a literal `name:` / `name =` is searched. */
const CANDIDATE_BUNDLES = [
  'client.js',
  'index.js',
  'lib/client.js',
  'lib/client/index.js',
  'dist/client.js',
  'dist/client/index.js',
]
const SECTION_WINDOW = 600
/** Settings-section entries the response carries; keeps the payload < 2 MiB. */
const MAX_SECTION_ENTRIES = 800
/** This plugin's own settings section id, mirrored from `src/client/app.js`. */
const OWN_SECTION_ID = 'agent-control-center'
/** Owner label for that row: the scan cannot read a linked checkout outside the fence. */
const OWN_OWNER = 'dsh-agent-control-center'
/** Duplicate-id findings the response carries. */
const MAX_CONFLICTS = 100
/** The literal a built client bundle must contain to register a settings section. */
const SECTION_TOKEN = 'settings.section'
/** Both `name: 'id'` and `name = "id"` shapes; single and double quotes. */
const SECTION_NAME = /\bname\s*[:=]\s*(['"])([^'"\r\n]{1,200})\1/g
/** Section ids sit beside the slot name: `{ name: 'settings.section', id: 'websearch' }`. */
const SECTION_ID = /\bid\s*[:=]\s*(['"])([^'"\r\n]{1,200})\1/g
/** Own settings namespace reported for this plugin row. */
const OWN_NS = 'acc'
/** Static scan limitation, stated in every successful section response. */
const STATIC_SCAN_NOTE = '静态扫描：只覆盖构建产物内的字面量注册，可能漏检动态生成的 id'
/** Configured origins echoed back; the config validator already caps at 20. */
const MAX_ORIGINS = 20
/** Recent HTTP decisions kept for explanation (the core trail already caps at 50). */
const MAX_RECENT = 20
/** Probe pairs one request may test; the page sends the ones it displays. */
const MAX_PROBES = 5
/** Host/origin lengths echoed back in a probe or trail row. */
const MAX_AUTHORITY = 200

/**
 * Why the plugin fence refused a request, in words a page can show.
 * @type {Record<string, { verdict: string, hint: string }>}
 */
const ACCESS_CODES = {
  'loopback_peer': {
    verdict: '请求不是从本机回环发起的',
    hint: '宿主的 connection 服务负责代理来源；本插件的回退 fence 只信任回环对端',
  },
  no_host: { verdict: '回环请求没有 Host 头（宿主传输层的合成请求）', hint: '浏览器与代理总会带 Host；缺失时按回环对端放行' },
  unparsable_host: { verdict: 'Host 无法解析为权限（authority）', hint: '检查代理是否改写了 Host' },
  untrusted_host: {
    verdict: 'Host 既不是本机回环，也不在 allowedOrigins 白名单里',
    hint: '把访问地址（如 https://dsh.sepic.space）加进 config.allowedOrigins，或用宿主 --trusted-host 声明',
  },
  cross_site: {
    verdict: '浏览器把请求标成了 cross-site',
    hint: '插件接口只接受同源页面的 fetch；跨站页面无法调用',
  },
  origin_unparsable: { verdict: 'Origin 头不是合法的 http(s) 来源', hint: '检查代理是否改写或拼接了 Origin' },
  origin_mismatch: {
    verdict: 'Origin 与请求 Host 不同源，且该 Origin 不在白名单',
    hint: '从与代理一致的地址打开页面；需要跨源时把页面 Origin 和访问 Host 都写进 allowedOrigins',
  },
  'host-admitted': { verdict: '已由宿主 connection 服务放行', hint: '此时若仍是 401，问题在登录凭据而不在来源信任' },
}

/** Settings evidence source and the explicit no-value promise. */
const SETTINGS_NOTE =
  '来源 settings.describe({ redactSecrets:true })：只返回命名空间元数据与 secret 键名，schema/value/base/user 原值不进入响应'

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {unknown} error
 * @returns {string} a short, readable failure text
 */
function errorMessage(error) {
  if (error !== null && typeof error === 'object' && typeof (/** @type {Record<string, unknown>} */ (error).message) === 'string') {
    return /** @type {string} */ (/** @type {Record<string, unknown>} */ (error).message)
  }
  return String(error)
}

/**
 * @param {unknown} error
 * @returns {string} the errno-style code, when the error carries one
 */
function errorCode(error) {
  if (error !== null && typeof error === 'object') {
    const code = /** @type {Record<string, unknown>} */ (error).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return ''
}

/**
 * Whether a namespace's `user` layer carries at least one user-defined value.
 * The layer itself is never returned; only this boolean is.
 * @param {unknown} user
 * @returns {boolean}
 */
function hasUserValue(user) {
  if (typeof user === 'string') return user.length > 0
  return isPlainObject(user) && Object.keys(user).length > 0
}

/**
 * Only the names of a schema-declared secret slot, joined with dots. Values
 * never appear in a host descriptor, so a name is the most the page needs.
 * @param {unknown} slotPath
 * @returns {string}
 */
function secretPathKey(slotPath) {
  if (typeof slotPath === 'string') return slotPath
  if (!Array.isArray(slotPath)) return ''
  const parts = []
  for (const part of slotPath) {
    if (typeof part === 'string' && part.length > 0) parts.push(part)
  }
  return parts.join('.')
}

/**
 * Serialize one value only to test whether it is already in redacted form. A
 * value JSON cannot represent is reported as unverified.
 * @param {unknown} value
 * @returns {string | null}
 */
function serializable(value) {
  try {
    const text = JSON.stringify(value)
    return typeof text === 'string' ? text : null
  } catch {
    return null
  }
}

/**
 * @param {Record<string, any>} core
 * @returns {Record<string, any>} the health module record
 */
export default function createModule(core) {
  const { util, errors } = core

  /**
   * Read one host service. `ctx.get` throws for an unmounted service in the
   * Cordis contract, so a missing service is an expected answer, not a failure.
   * @param {string} name
   * @returns {any}
   */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /**
   * A degradation record. Health methods never throw on a missing host fact;
   * the reason states what could not be read and the hint names the next step.
   * @param {string} reason
   * @param {string} [hint]
   * @returns {Record<string, unknown>}
   */
  function unavailable(reason, hint) {
    return {
      available: false,
      reason: String(reason),
      ...(hint === undefined ? {} : { hint: String(hint) }),
    }
  }

  /**
   * Health methods accept no parameters. A non-object params bag is a caller
   * bug that reaches the HTTP boundary as a structured 400, not a probe answer.
   * @param {unknown} params
   */
  function assertParams(params) {
    if (params === undefined || params === null) return
    if (!util.isPlainObject(params)) {
      throw errors.badRequest('params 必须是对象', { hint: '健康检查方法不使用参数，传空对象或省略即可' })
    }
    // Prototype-polluting keys are rejected here for the same boundary reason.
    util.paramsObject(params)
  }

  /**
   * The plugin's own row, as far as `core.config` proves it. The settings
   * namespace is reported even when the row is absent so a page can say what it
   * expected to find.
   * @returns {{ ns: string, declared: boolean, enabled: boolean }}
   */
  function ownRow() {
    const config = core.config
    const declared = isPlainObject(config) && Object.keys(config).length > 0
    return {
      ns: OWN_NS,
      declared,
      enabled: declared && config.enabled !== false,
    }
  }

  /**
   * Host version a fallback compatibility evaluation may use. Only a version
   * the compatibility layer itself already recorded qualifies; guessing one
   * would turn an unknown host into a claimed-compatible one.
   * @returns {string | null}
   */
  function recordedHostVersion() {
    const compatibility = core.compatibility
    if (!isPlainObject(compatibility)) return null
    if (typeof compatibility.version === 'string' && compatibility.version.length > 0) return compatibility.version
    if (isPlainObject(compatibility.detection) && typeof compatibility.detection.version === 'string' && compatibility.detection.version.length > 0) {
      return compatibility.detection.version
    }
    return null
  }

  /**
   * Normalize a compatibility verdict to the five facts this module reports.
   * Reason texts are redacted because a host version string can be arbitrary.
   * @param {unknown} verdict
   * @param {string} source
   * @returns {Record<string, unknown>}
   */
  function normalizeVerdict(verdict, source) {
    const reasons = []
    const rawReasons = isPlainObject(verdict) && Array.isArray(verdict.reasons) ? verdict.reasons : []
    for (const reason of rawReasons.slice(0, MAX_REASONS)) {
      if (!isPlainObject(reason)) continue
      reasons.push({
        code: typeof reason.code === 'string' ? reason.code : '',
        severity: reason.severity === 'error' || reason.severity === 'warn' ? reason.severity : 'info',
        text: util.redact(typeof reason.text === 'string' ? reason.text : '', 300),
      })
    }
    return {
      available: true,
      source,
      level: isPlainObject(verdict) && typeof verdict.level === 'string' ? verdict.level : 'unknown',
      version: isPlainObject(verdict) && typeof verdict.version === 'string' ? util.redact(verdict.version, 120) : null,
      readOnly: isPlainObject(verdict) && verdict.readOnly === true,
      reasons,
    }
  }

  /** @returns {Promise<Record<string, unknown>>} */
  async function pluginsMethod(params) {
    assertParams(params)
    const manager = service('pluginManager')
    if (manager === undefined || manager === null) {
      return unavailable('宿主未提供 pluginManager 服务', '请在 DSH 原生的插件管理页查看当前 profile 的插件行')
    }
    if (typeof manager.listPlugins !== 'function') {
      return unavailable('pluginManager 缺少 listPlugins 方法', '该宿主版本的插件管理服务不提供清单读取；请改用原生插件页')
    }
    let rows
    try {
      rows = await manager.listPlugins()
    } catch (error) {
      return unavailable('读取插件清单失败', util.redact(errorMessage(error), 160))
    }
    if (!Array.isArray(rows)) {
      return unavailable('pluginManager.listPlugins 的返回值不是数组', '宿主接口可能已变更；请提交该宿主版本的接口定义')
    }

    /** @type {Array<{ entryId: string, moduleName: string, patchId: string | null, readOnlyReason: string | null }>} */
    const items = []
    /**
     * Only conditions that break loading belong here. A module loaded by several
     * entries is normal composition (each preset variant loads its own copy), so
     * duplicates are reported under `shared` instead of as anomalies; likewise
     * `readOnlyReason=unaddressable` only means the row cannot be patched, which
     * the row itself already states.
     * @type {Array<{ kind: string, detail: string }>}
     */
    const anomalies = []
    /** @type {Array<{ moduleName: string, count: number, entryIds: string[] }>} */
    const shared = []
    let readOnlyCount = 0
    const seenEntryIds = new Set()
    /** @type {Map<string, string[]>} */
    const byModuleName = new Map()
    for (const row of rows.slice(0, MAX_PLUGIN_ITEMS)) {
      if (!isPlainObject(row)) continue
      const entryId = util.redact(typeof row.entryId === 'string' ? row.entryId : '', 160)
      const moduleName = util.redact(typeof row.moduleName === 'string' ? row.moduleName : '', 160)
      const patchId = typeof row.patchId === 'string' && row.patchId.length > 0 ? util.redact(row.patchId, 160) : null
      const readOnlyReason = typeof row.readOnlyReason === 'string' && row.readOnlyReason.length > 0 ? util.redact(row.readOnlyReason, 120) : null
      items.push({ entryId, moduleName, patchId, readOnlyReason })
      if (readOnlyReason !== null) readOnlyCount += 1
      // A row without a module cannot be loaded at all; that is the one condition
      // reported per row.
      if (moduleName.length === 0 && anomalies.length < MAX_ANOMALIES) {
        anomalies.push({ kind: 'missing-module', detail: util.redact(`插件行 ${entryId || '(无 entryId)'} 没有 moduleName，无法加载`, 400) })
      }
      // Two rows with the same entry id are a real conflict: one of them is
      // unreachable from the profile patch.
      if (entryId.length > 0) {
        if (seenEntryIds.has(entryId) && anomalies.length < MAX_ANOMALIES) {
          anomalies.push({ kind: 'duplicate-entry', detail: util.redact(`entryId ${entryId} 出现多次，profile patch 只能命中其中一个`, 400) })
        }
        seenEntryIds.add(entryId)
      }
      if (moduleName.length > 0) {
        const ids = byModuleName.get(moduleName)
        if (ids === undefined) byModuleName.set(moduleName, [entryId])
        else ids.push(entryId)
      }
    }
    let sharedTotal = 0
    for (const [moduleName, entryIds] of byModuleName) {
      if (entryIds.length < 2) continue
      sharedTotal += 1
      if (shared.length < MAX_ANOMALIES) shared.push({ moduleName, count: entryIds.length, entryIds })
    }

    return { available: true, source: 'pluginManager', items, anomalies, shared, sharedTotal, readOnlyCount }
  }

  /** @returns {Promise<Record<string, unknown>>} */
  async function settingsMethod(params) {
    assertParams(params)
    const own = ownRow()
    const settings = service('settings')
    if (settings === undefined || settings === null || typeof settings.describe !== 'function') {
      return {
        ...unavailable('宿主未提供 settings.describe 服务', '设置页仍需宿主完成命名空间注册；本插件不读取宿主配置值'),
        own,
        redactionVerified: false,
        note: SETTINGS_NOTE,
      }
    }
    let descriptors
    try {
      // RED LINE: without this option `describe()` returns plaintext keys. The
      // option is the only reason the response may carry secret *names* at all.
      descriptors = await settings.describe({ redactSecrets: true })
    } catch (error) {
      return {
        ...unavailable('读取设置描述失败', util.redact(errorMessage(error), 160)),
        own,
        redactionVerified: false,
        note: SETTINGS_NOTE,
      }
    }
    if (!Array.isArray(descriptors)) {
      return {
        ...unavailable('settings.describe 的返回值不是数组', '宿主接口可能已变更；请提交该宿主版本的 settings 类型定义'),
        own,
        redactionVerified: false,
        note: SETTINGS_NOTE,
      }
    }

    let redactionVerified = true
    let secretsIncomplete = false
    /** @type {Array<{ ns: string, revision: number | null, autoGenerate: boolean, hasValue: boolean, secretKeys: string[] }>} */
    const namespaces = []
    for (const descriptor of descriptors.slice(0, MAX_NAMESPACES)) {
      if (!isPlainObject(descriptor)) {
        redactionVerified = false
        continue
      }
      const ns = typeof descriptor.ns === 'string' ? descriptor.ns : ''
      const emittedNs = util.redact(ns, 200)
      if (emittedNs !== ns) redactionVerified = false
      const secrets = Array.isArray(descriptor.secrets) ? descriptor.secrets : null
      const secretKeys = []
      if (secrets === null) {
        // The host adds the slot list whenever `redactSecrets` is honoured. A
        // minimal host-like double may omit it, so the claim is not failed
        // outright; it is scoped to the slots the service actually returned.
        secretsIncomplete = true
      } else {
        for (const secret of secrets) {
          if (secretKeys.length >= MAX_SECRET_KEYS) break
          const key = util.redact(secretPathKey(isPlainObject(secret) ? secret.path : undefined), 200)
          secretKeys.push(key)
          const payload = serializable(secret)
          if (payload === null || util.redact(payload, payload.length + 1) !== payload) redactionVerified = false
        }
      }
      namespaces.push({
        ns: emittedNs,
        revision: typeof descriptor.revision === 'number' && Number.isFinite(descriptor.revision) ? descriptor.revision : null,
        autoGenerate: descriptor.autoGenerate === true,
        hasValue: hasUserValue(descriptor.user),
        secretKeys,
      })
    }

    const noteParts = [SETTINGS_NOTE]
    if (!redactionVerified) {
      noteParts.push('检测到未按脱敏形态返回的 secrets（可能是未经 redactSecrets 的宿主），原值已丢弃')
    } else if (secretsIncomplete) {
      noteParts.push('部分命名空间未返回 secrets 槽位列表：脱敏只按已返回的槽位核对')
    }
    return {
      available: true,
      namespaces,
      own,
      redactionVerified,
      note: noteParts.join('；'),
    }
  }

  /**
   * The DSH home the scan reads. `normalizeConfig` records it on `config`;
   * the environment and the user home are the documented fallbacks.
   * @returns {string}
   */
  function resolveDshHome() {
    const configured = isPlainObject(core.config) ? core.config.dshHome : undefined
    if (typeof configured === 'string' && configured.length > 0) return configured
    const fromEnv = process.env.DSH_HOME
    if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
    return path.join(os.homedir(), '.dsh')
  }

  /**
   * A scan target: one package directory under a profile's node_modules.
   * @typedef {{ name: string, dir: string }} ScanPackage
   */

  /**
   * A profile package entry is normally a directory, but pnpm links some
   * packages as symlinks; both count as a package candidate. `resolveRead`
   * later decides whether the target is admissible.
   * @param {import('node:fs').Dirent} entry
   * @returns {boolean}
   */
  function isPackageEntry(entry) {
    return entry.isDirectory() || entry.isSymbolicLink()
  }

  /**
   * One-level package discovery. `dsh-*` packages are taken directly; a
   * `@scope` directory contributes every package one level below it. Packages
   * seen in an earlier profile win, so the same shared bundle is not rescanned
   * (and cannot self-conflict) across profiles.
   * @param {string} profilesRoot
   * @returns {Promise<ScanPackage[]>}
   */
  async function discoverPackages(profilesRoot) {
    /** @type {ScanPackage[]} */
    const packages = []
    /** @type {Set<string>} */
    const seen = new Set()
    // Callers turn an absent profiles directory into the documented
    // available:false answer; every other read failure degrades the same way.
    const profileEntries = await readdir(profilesRoot, { withFileTypes: true })
    for (const profile of profileEntries) {
      if (!isPackageEntry(profile)) continue
      const nodeModules = path.join(profilesRoot, profile.name, 'node_modules')
      let entries
      try {
        entries = await readdir(nodeModules, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.name.startsWith('dsh-') && isPackageEntry(entry)) {
          if (seen.has(entry.name)) continue
          seen.add(entry.name)
          packages.push({ name: entry.name, dir: path.join(nodeModules, entry.name) })
          continue
        }
        if (entry.name.startsWith('@') && isPackageEntry(entry)) {
          let scoped
          try {
            scoped = await readdir(path.join(nodeModules, entry.name), { withFileTypes: true })
          } catch {
            continue
          }
          for (const child of scoped) {
            if (!isPackageEntry(child)) continue
            const name = `${entry.name}/${child.name}`
            if (seen.has(name)) continue
            seen.add(name)
            packages.push({ name, dir: path.join(nodeModules, entry.name, child.name) })
          }
        }
      }
    }
    packages.sort((left, right) => left.name.localeCompare(right.name))
    return packages
  }

  /**
   * Locate and read one package's client bundle through the path fence:
   * `client.js` when it exists, otherwise `index.js`. A fence denial, an absent
   * file, an oversized bundle and an unreadable file all skip the package and
   * are reported as the scan's reason when nothing else was readable.
   * @param {string} home
   * @param {ScanPackage} packageEntry
   * @param {string[]} skippedReasons
   * @returns {Promise<{ file: string, text: string } | null>}
   */
  async function readBundle(home, packageEntry, skippedReasons, budget) {
    if (core.paths === undefined || core.paths === null || typeof core.paths.resolveRead !== 'function') {
      skippedReasons.push('core.paths.resolveRead 不可用')
      return null
    }
    for (const filename of CANDIDATE_BUNDLES) {
      const candidate = path.join(packageEntry.dir, filename)
      let resolved
      try {
        resolved = await core.paths.resolveRead(candidate)
      } catch (error) {
        skippedReasons.push(`${packageEntry.name}/${filename}: ${util.redact(errorMessage(error), 120)}`)
        continue
      }
      let info
      try {
        info = await stat(resolved.absolute)
      } catch {
        continue
      }
      if (!info.isFile()) continue
      if (info.size > MAX_BUNDLE_BYTES) {
        skippedReasons.push(`${packageEntry.name}/${filename}: 超过 ${MAX_BUNDLE_BYTES} 字节，已跳过`)
        continue
      }
      if (budget.read + info.size > MAX_TOTAL_BUNDLE_BYTES) {
        skippedReasons.push(`${packageEntry.name}/${filename}: 总读取量超过 ${MAX_TOTAL_BUNDLE_BYTES} 字节，已跳过`)
        continue
      }
      budget.read += info.size
      let text
      try {
        text = await readFile(resolved.absolute, 'utf8')
      } catch (error) {
        skippedReasons.push(`${packageEntry.name}/${filename}: ${util.redact(errorMessage(error), 120)}`)
        continue
      }
      const relative = path.relative(home, resolved.absolute)
      const display = relative.length > 0 && !relative.startsWith('..')
        ? relative.split(path.sep).join('/')
        : path.basename(resolved.absolute)
      return { file: display, text }
    }
    return null
  }

  /**
   * Read every `settings.section` occurrence and the literal `name:` /
   * `name =` string values that follow within {@link SECTION_WINDOW}. The slot
   * name itself is not a section id, so it is ignored. Duplicate ids keep every
   * owner; the conflict list is derived from that set.
   * @param {string} text
   * @param {string} owner
   * @param {string} file
   * @param {Array<{ id: string, owner: string, file: string }>} sections
   * @param {Set<string>} seen
   * @param {Map<string, Set<string>>} ownersById
   */
  function extractSections(text, owner, file, sections, seen, ownersById) {
    let cursor = text.indexOf(SECTION_TOKEN)
    while (cursor !== -1) {
      const window = text.slice(cursor + SECTION_TOKEN.length, cursor + SECTION_TOKEN.length + SECTION_WINDOW)
      const ids = [...window.matchAll(SECTION_ID)].map((match) => match[2])
      const names = [...window.matchAll(SECTION_NAME)].map((match) => match[2]).filter((name) => name !== SECTION_TOKEN)
      for (const id of ids.length > 0 ? ids : names) {
        if (id.length === 0 || id === SECTION_TOKEN || id.startsWith(`${SECTION_TOKEN}.`)) continue
        const key = `${owner}\u0000${file}\u0000${id}`
        if (seen.has(key)) continue
        seen.add(key)
        if (sections.length >= MAX_SECTION_ENTRIES) return
        const entry = {
          id: util.redact(id, 200),
          owner: util.redact(owner, 160),
          file: util.redact(file, 300),
        }
        sections.push(entry)
        const owners = ownersById.get(entry.id)
        if (owners === undefined) ownersById.set(entry.id, new Set([entry.owner]))
        else owners.add(entry.owner)
      }
      cursor = text.indexOf(SECTION_TOKEN, cursor + SECTION_TOKEN.length)
    }
  }

  /** @returns {Promise<Record<string, unknown>>} */
  async function sectionsMethod(params) {
    assertParams(params)
    if (core.paths === undefined || core.paths === null || typeof core.paths.resolveRead !== 'function') {
      return {
        ...unavailable('路径围栏不可用：无法读取 DSH profiles 下的客户端 bundle', '请确认 core.paths 已装配；静态扫描不会绕过路径围栏直接读盘'),
        note: STATIC_SCAN_NOTE,
      }
    }
    const home = resolveDshHome()
    let profilesRoot
    try {
      // Every filesystem access starts at a fenced path. The production fence
      // refuses `$DSH_HOME/profiles` as host-internal data, so this answer is
      // the honest one there instead of a scan behind the fence's back.
      profilesRoot = (await core.paths.resolveRead(path.join(home, 'profiles'))).absolute
    } catch (error) {
      return {
        ...unavailable('读取 DSH profiles 目录被路径围栏拒绝', util.redact(errorMessage(error), 160)),
        note: STATIC_SCAN_NOTE,
      }
    }
    let packages
    try {
      packages = await discoverPackages(profilesRoot)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return {
          ...unavailable('未找到 DSH profiles 目录', '无法静态扫描 settings.section：该路径下没有 profiles；请确认 DSH_HOME 指向运行中的 profile 根'),
          note: STATIC_SCAN_NOTE,
        }
      }
      return {
        ...unavailable('读取 DSH profiles 目录失败', util.redact(errorMessage(error), 160)),
        note: STATIC_SCAN_NOTE,
      }
    }
    if (packages.length === 0) {
      return {
        ...unavailable('profiles 下没有可扫描的客户端包（dsh-* 或 @*/*）', '该 profile 可能只安装了本插件；静态扫描没有输入'),
        note: STATIC_SCAN_NOTE,
      }
    }

    const scanned = { packages: 0, files: 0 }
    /** @type {Array<{ id: string, owner: string, file: string }>} */
    const sections = []
    const seen = new Set()
    /** @type {Map<string, Set<string>>} */
    const ownersById = new Map()
    /** @type {string[]} */
    const skippedReasons = []
    const budget = { read: 0 }

    for (const packageEntry of packages) {
      if (scanned.files >= MAX_SCAN_FILES) break
      scanned.packages += 1
      const bundle = await readBundle(home, packageEntry, skippedReasons, budget)
      if (bundle === null) continue
      scanned.files += 1
      extractSections(bundle.text, packageEntry.name, bundle.file, sections, seen, ownersById)
    }

    if (scanned.files === 0) {
      const firstSkip = skippedReasons.length > 0 ? `首个跳过原因：${skippedReasons[0]}` : '未找到 client.js/index.js'
      return {
        ...unavailable(
          'profiles 下没有可读的客户端 bundle',
          `${firstSkip}；扫描只读取经 core.paths.resolveRead 放行的 client.js/index.js（≤${MAX_BUNDLE_BYTES} 字节）`,
        ),
        note: STATIC_SCAN_NOTE,
      }
    }

    /** @type {Array<{ kind: string, id: string, owners: string[], suggestion: string }>} */
    // The plugin's own registration is known by constant (its bundle lives in a
    // linked checkout the fence refuses), so it joins the inventory here.
    const ownScanned = [...ownersById.values()].some((owners) => owners.has(OWN_OWNER))
    if (!ownScanned) {
      const existing = sections.find((entry) => entry.id === OWN_SECTION_ID)
      if (existing === undefined) {
        sections.push({ id: OWN_SECTION_ID, owner: OWN_OWNER, file: '(plugin constant)' })
      } else {
        existing.file = `${existing.file} + (plugin constant)`
      }
      const owners = ownersById.get(OWN_SECTION_ID)
      if (owners === undefined) ownersById.set(OWN_SECTION_ID, new Set([OWN_OWNER]))
      else owners.add(OWN_OWNER)
    }

    const conflicts = []
    for (const [id, owners] of ownersById) {
      if (owners.size < 2 || conflicts.length >= MAX_CONFLICTS) continue
      const list = [...owners].sort().slice(0, 50)
      conflicts.push({
        kind: 'duplicate-id',
        id,
        owners: list,
        suggestion: util.redact(
          `settings.section id "${id}" 被多个客户端包注册（${list.join('、')}）：宿主侧会出现重复设置项或 id 冲突，请只保留一个注册者或给 id 加包前缀`,
          600,
        ),
      })
    }
    conflicts.sort((left, right) => left.id.localeCompare(right.id))

    return {
      available: true,
      method: 'static-scan',
      scanned,
      sections,
      conflicts,
      own: { id: OWN_SECTION_ID, owner: OWN_OWNER, source: 'plugin-constant', scanned: ownScanned },
      note: STATIC_SCAN_NOTE,
    }
  }

  /** @returns {Promise<Record<string, unknown>>} */
  async function compatMethod(params) {
    assertParams(params)
    const compatibility = core.compatibility
    if (isPlainObject(compatibility) && typeof compatibility.current === 'function') {
      try {
        return normalizeVerdict(compatibility.current(), 'compatibility.current')
      } catch {
        // A live verdict that cannot be read is not authoritative; evaluate the
        // same layer locally rather than reporting a fabricated state.
      }
    }
    if (core.caps === undefined || core.caps === null || typeof core.caps.snapshot !== 'function') {
      return unavailable(
        '兼容层不可用：core.compatibility.current() 与 core.caps.snapshot() 均不可用',
        '请在宿主入口把兼容层实例挂到 core.compatibility，或确认 core.caps 已完成装配',
      )
    }
    let evaluate
    try {
      const compat = await import('../core/compat.js')
      evaluate = compat.evaluate
    } catch (error) {
      return unavailable('无法加载兼容层模块 core/compat.js', util.redact(errorMessage(error), 160))
    }
    try {
      const verdict = evaluate({ version: recordedHostVersion(), capabilities: core.caps.snapshot() })
      return normalizeVerdict(verdict, 'compat.evaluate')
    } catch (error) {
      return unavailable('兼容性判定失败', util.redact(errorMessage(error), 160))
    }
  }

  /**
   * Run one sub-probe, turning an unexpected throw into the same degradation
   * record every other failure uses.
   * @param {() => Promise<Record<string, unknown>>} probe
   * @returns {Promise<Record<string, unknown>>}
   */
  async function safeProbe(probe) {
    try {
      return await probe()
    } catch (error) {
      return unavailable('健康检查子项执行失败', util.redact(errorMessage(error), 160))
    }
  }

  /** @param {Record<string, any>} value @returns {'ok' | 'warn' | 'error'} */
  function pluginsSeverity(value) {
    if (value.available !== true) return 'error'
    return Array.isArray(value.anomalies) && value.anomalies.length > 0 ? 'warn' : 'ok'
  }

  /** @param {Record<string, any>} value @returns {'ok' | 'warn' | 'error'} */
  function settingsSeverity(value) {
    if (value.available !== true || value.redactionVerified !== true) return 'error'
    const own = isPlainObject(value.own) ? value.own : null
    if (own === null || own.declared !== true || own.enabled !== true) return 'warn'
    return 'ok'
  }

  /** @param {Record<string, any>} value @returns {'ok' | 'warn' | 'error'} */
  function sectionsSeverity(value) {
    if (value.available !== true) return 'error'
    return Array.isArray(value.conflicts) && value.conflicts.length > 0 ? 'warn' : 'ok'
  }

  /** @param {Record<string, any>} value @returns {'ok' | 'warn' | 'error'} */
  function driftSeverity(value) {
    if (value.available !== true) return 'warn'
    const drifts = Array.isArray(value.drifts) ? value.drifts : []
    if (drifts.some((drift) => drift.kind === 'startup-failed')) return 'error'
    return drifts.length > 0 ? 'warn' : 'ok'
  }

  /** @param {Record<string, any>} value @returns {'ok' | 'warn' | 'error'} */
  function compatSeverity(value) {
    if (value.available !== true) return 'error'
    if (value.level === 'unsupported') return 'error'
    if (value.readOnly === true || value.level === 'degraded' || value.level === 'unknown') return 'warn'
    return 'ok'
  }

  /**
   * Pick the most severe section; order decides ties so the answer is stable.
   * @param {Array<{ id: string, severity: 'ok' | 'warn' | 'error' }>} entries
   * @returns {{ severity: 'ok' | 'warn' | 'error', id: string }}
   */
  function pickWorst(entries) {
    const rank = { ok: 0, warn: 1, error: 2 }
    /** @type {{ severity: 'ok' | 'warn' | 'error', id: string }} */
    let worst = { severity: 'ok', id: 'none' }
    let worstRank = 0
    for (const entry of entries) {
      if (rank[entry.severity] > worstRank) {
        worstRank = rank[entry.severity]
        worst = { severity: entry.severity, id: entry.id }
      }
    }
    return worst
  }

  /**
   * Compare what the profile declares with what the Loader is running. Two
   * host services carry that evidence: `pluginManager` knows each row's
   * effective enablement and fiber phase, `configEditor` knows which rows are
   * addressable through the profile patch. Reading the patch file itself is
   * refused by the path fence, so this answer never claims to have parsed it.
   *
   * @param {Record<string, unknown>} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function driftMethod(params) {
    assertParams(params)
    // `listBundles()` walks every install location and costs seconds on a large
    // profile, so the bundle half is opt-in and the page asks for it on demand.
    const includeBundles = util.boolParam(isPlainObject(params) ? params : {}, 'includeBundles', false)
    const manager = service('pluginManager')
    const editor = service('configEditor')
    const notes = []
    /** @type {Array<{ entryId: string, moduleName: string, enabled: boolean | null, fiberPhase: string | null, addressable: boolean, inProfile: boolean | null }>} */
    /** @type {Map<string, string>} entryId → the id a profile patch would use */
    const profileIdsOf = new Map()
    const rows = []
    /** @type {Array<{ kind: string, id: string, detail: string, suggestion: string }>} */
    const drifts = []

    if (manager === undefined || manager === null || typeof manager.listPlugins !== 'function') {
      notes.push('宿主未提供 pluginManager.listPlugins：无法比较声明与运行时')
    } else {
      let listed
      try {
        listed = await manager.listPlugins()
      } catch (error) {
        notes.push(`pluginManager.listPlugins 失败：${util.redact(errorMessage(error), 120)}`)
        listed = null
      }
      if (Array.isArray(listed)) {
        for (const row of listed.slice(0, MAX_PLUGIN_ITEMS)) {
          if (!isPlainObject(row)) continue
          const entryId = util.redact(typeof row.entryId === 'string' ? row.entryId : '', 160)
          const moduleName = util.redact(typeof row.moduleName === 'string' ? row.moduleName : '', 160)
          const enabled = typeof row.enabled === 'boolean' ? row.enabled : null
          const fiberPhase = typeof row.fiberPhase === 'string' ? row.fiberPhase : null
          const addressable = typeof row.patchId === 'string' && row.patchId.length > 0
          // Loader entry ids carry an `include:` prefix; profile patch ids do not.
          const profileId = entryId.startsWith('include:') ? entryId.slice('include:'.length) : entryId
          rows.push({ entryId, moduleName, enabled, fiberPhase, addressable, inProfile: null })
          profileIdsOf.set(entryId, profileId)
          const diagnostic = typeof row.diagnostic === 'string' && row.diagnostic.length > 0
            ? util.redact(row.diagnostic, 300)
            : null
          if (diagnostic !== null && drifts.length < MAX_ANOMALIES) {
            drifts.push({
              kind: 'startup-failed',
              id: entryId || moduleName,
              detail: `插件行 ${moduleName || entryId} 启动失败：${diagnostic}`,
              suggestion: '修好该插件的配置或依赖后重载 profile；本页只读，不会替你重启或改写行',
            })
          }
          if (enabled === true && fiberPhase !== null && fiberPhase !== 'active' && drifts.length < MAX_ANOMALIES) {
            drifts.push({
              kind: 'enabled-not-running',
              id: entryId || moduleName,
              detail: `插件行 ${moduleName || entryId} 声明为启用但运行时相位是 ${fiberPhase}`,
              suggestion: '确认该模块是否加载失败（见 diagnostics 行），必要时在 DSH 原生插件页重载',
            })
          }
          if (enabled === false && fiberPhase === 'active' && drifts.length < MAX_ANOMALIES) {
            drifts.push({
              kind: 'disabled-but-running',
              id: entryId || moduleName,
              detail: `插件行 ${moduleName || entryId} 声明为停用但运行时仍在 active`,
              suggestion: '该行多半是在本次会话启动后才被停用；重载 profile 才会真正卸载',
            })
          }
        }
      } else if (listed !== null) {
        notes.push('pluginManager.listPlugins 的返回值不是数组')
      }
    }

    /** @type {Set<string>} */
    const mountedIds = new Set()
    if (editor === undefined || editor === null || typeof editor.entries !== 'function') {
      notes.push('宿主未提供 configEditor.entries：无法确认哪些行能通过 profile patch 寻址')
    } else {
      try {
        const entries = editor.entries()
        for (const entry of (Array.isArray(entries) ? entries : []).slice(0, MAX_PLUGIN_ITEMS)) {
          const id = isPlainObject(entry) && isPlainObject(entry.options) && typeof entry.options.id === 'string'
            ? entry.options.id
            : null
          if (id !== null) mountedIds.add(util.redact(id, 160))
        }
      } catch (error) {
        notes.push(`configEditor.entries 失败：${util.redact(errorMessage(error), 120)}`)
      }
    }

    /**
     * Rows provided by a bundle or by the installation itself are addressable
     * through the plugin manager but not owned by this profile's patch. That is
     * normal, not drift: it is reported as a count so nobody reads the rows
     * list as "profile rows".
     */
    if (mountedIds.size > 0 && rows.length > 0) {
      let inProfile = 0
      for (const row of rows) {
        const profileId = profileIdsOf.get(row.entryId) ?? row.entryId
        const owned = mountedIds.has(profileId)
        row.inProfile = owned
        if (owned) inProfile += 1
      }
      const outside = rows.length - inProfile
      if (outside > 0) {
        notes.push(`${outside} 行由 bundle 或安装自带的 patch 提供，不受本 profile 的 patch 管辖；调整它们要用 DSH 原生插件页`)
      }
    }

    // A bundle the profile asks for but the installation cannot provide.
    if (includeBundles !== true) {
      notes.push('未检查 bundle 安装状态：`includeBundles: true` 会读取每个安装位置，通常需要数秒')
    } else if (manager !== undefined && manager !== null && typeof manager.listBundles === 'function') {
      try {
        const bundles = await manager.listBundles()
        for (const bundle of (Array.isArray(bundles) ? bundles : []).slice(0, MAX_PLUGIN_ITEMS)) {
          if (!isPlainObject(bundle) || bundle.availability !== 'missing') continue
          if (drifts.length >= MAX_ANOMALIES) break
          const name = util.redact(typeof bundle.name === 'string' ? bundle.name : '', 160)
          drifts.push({
            kind: 'declared-not-installed',
            id: name,
            detail: `profile 声明了 bundle ${name}，但安装目录里找不到它（availability=missing）`,
            suggestion: '重新安装该 bundle，或从 profile 里移除这一行',
          })
        }
      } catch (error) {
        notes.push(`pluginManager.listBundles 失败：${util.redact(errorMessage(error), 120)}`)
      }
    }

    const self = rows.find((row) => row.moduleName === 'dsh-agent-control-center')
    return {
      available: rows.length > 0 || mountedIds.size > 0,
      source: 'pluginManager.listPlugins + pluginManager.listBundles + configEditor.entries',
      rows,
      mountedRows: mountedIds.size,
      inProfileRows: rows.filter((row) => row.inProfile === true).length,
      bundlesChecked: includeBundles === true,
      self: self === undefined
        ? null
        : {
            entryId: self.entryId,
            profileId: profileIdsOf.get(self.entryId) ?? self.entryId,
            enabled: self.enabled,
            fiberPhase: self.fiberPhase,
            addressable: self.addressable,
            inProfile: self.inProfile,
          },
      drifts,
      notes,
      note: '只读比较：不解析 profile patch 文件（该文件可能含插件密钥，路径围栏按设计拒绝读取），因此「声明」一侧取自 pluginManager 的清单与寻址结果，本页不声称读到了 YAML 内容。',
    }
  }

  /** @returns {Promise<Record<string, unknown>>} */
  async function summaryMethod(params) {
    assertParams(params)
    const [plugins, settings, sections, drift, compat] = await Promise.all([
      safeProbe(() => pluginsMethod()),
      safeProbe(() => settingsMethod()),
      safeProbe(() => sectionsMethod()),
      safeProbe(() => driftMethod()),
      safeProbe(() => compatMethod()),
    ])
    const own = ownRow()
    const worst = pickWorst([
      { id: 'plugins', severity: pluginsSeverity(plugins) },
      { id: 'settings', severity: settingsSeverity(settings) },
      { id: 'sections', severity: sectionsSeverity(sections) },
      { id: 'drift', severity: driftSeverity(drift) },
      { id: 'compat', severity: compatSeverity(compat) },
    ])
    return {
      generatedAt: new Date().toISOString(),
      plugins: {
        total: plugins.available === true && Array.isArray(plugins.items) ? plugins.items.length : null,
        anomalies: plugins.available === true && Array.isArray(plugins.anomalies) ? plugins.anomalies.length : null,
        shared: plugins.available === true && typeof plugins.sharedTotal === 'number' ? plugins.sharedTotal : null,
      },
      settings: {
        namespaces: settings.available === true && Array.isArray(settings.namespaces) ? settings.namespaces.length : null,
        own: isPlainObject(settings.own) ? settings.own : own,
        redactionVerified: settings.available === true && settings.redactionVerified === true,
      },
      sections: {
        count: sections.available === true && Array.isArray(sections.sections) ? sections.sections.length : null,
        conflicts: sections.available === true && Array.isArray(sections.conflicts) ? sections.conflicts.length : null,
      },
      drift: {
        rows: Array.isArray(drift.rows) ? drift.rows.length : null,
        mounted: typeof drift.mountedRows === 'number' ? drift.mountedRows : null,
        count: Array.isArray(drift.drifts) ? drift.drifts.length : null,
      },
      compat: {
        level: compat.available === true && typeof compat.level === 'string' ? compat.level : null,
        readOnly: compat.available === true ? compat.readOnly === true : null,
      },
      worst,
    }
  }


  /**
   * Explain this plugin's access fence: the configured origin whitelist, the
   * host layer's verdict for the deployed address, and the recent decisions
   * recorded by the HTTP channel. Optional `params.probe` tests arbitrary
   * `{ host, origin }` pairs the same way, which is how a page checks its own
   * address without waiting for a 403 to happen.
   * @param {unknown} params
   * @returns {Promise<Record<string, unknown>>}
   */
  async function originsMethod(params) {
    assertParams(params)
    const input = isPlainObject(params) ? params : {}
    const rawProbes = Array.isArray(input.probe) ? input.probe.slice(0, MAX_PROBES) : []
    /** @type {Array<{ host: string, origin: string }>} */
    const probes = []
    for (const candidate of rawProbes) {
      if (!isPlainObject(candidate)) continue
      const host = typeof candidate.host === 'string' ? candidate.host.trim() : ''
      const origin = typeof candidate.origin === 'string' ? candidate.origin.trim() : ''
      if (host.length === 0 || host.length > MAX_AUTHORITY) continue
      if (origin.length > MAX_AUTHORITY) continue
      probes.push({ host, origin })
    }

    const configuredOrigins = Array.isArray(core.config.allowedOrigins) ? core.config.allowedOrigins.slice(0, MAX_ORIGINS) : []
    const hostLayerAvailable = typeof core.accessProbe === 'function'
    const webServer = service('webServer')
    const webApp = service('webApp')

    /** @type {Record<string, unknown> | null} */
    let listener = null
    if (webServer !== undefined && webServer !== null) {
      const host = typeof webServer.host === 'string' ? util.redact(webServer.host, MAX_AUTHORITY) : null
      const protocol = typeof webServer.protocol === 'string' ? util.redact(webServer.protocol, 20) : null
      listener = { host, protocol }
    }
    let advertisedUrl = null
    if (webApp !== undefined && webApp !== null && typeof webApp.getAdvertisedUrl === 'function') {
      try {
        const text = webApp.getAdvertisedUrl()
        advertisedUrl = typeof text === 'string' ? util.redact(text, MAX_AUTHORITY) : null
      } catch (error) {
        advertisedUrl = null
        listener = { ...(listener ?? {}), advertisedError: util.redact(errorMessage(error), 160) }
      }
    }

    /**
     * What the deployment answers for one (Host, Origin) pair: a real loopback
     * request through the plugin prefix, so the answer is the host layer's own
     * verdict (403 refused, 401 trusted but no credential, 200 allowed). The
     * probe exists only in the startup wiring; when it is missing the layer is
     * reported as unknown instead of guessed.
     * @param {string} host
     * @param {string} origin
     * @returns {Promise<{ verdict: 'trusted' | 'untrusted' | 'unknown', status: number | null, detail: string }>}
     */
    async function hostVerdict(host, origin) {
      if (typeof core.accessProbe !== 'function') {
        return { verdict: 'unknown', status: null, detail: '插件未提供访问探测（旧版本）；无法验证宿主层' }
      }
      let result
      try {
        result = await core.accessProbe({ host, origin })
      } catch (error) {
        return { verdict: 'unknown', status: null, detail: util.redact(errorMessage(error), 160) }
      }
      if (result === null || typeof result !== 'object' || typeof result.status !== 'number') {
        const detail = result !== null && typeof result === 'object' && typeof result.detail === 'string' && result.detail.length > 0
          ? util.redact(result.detail, 200)
          : '探测没有返回 HTTP 状态'
        return { verdict: 'unknown', status: null, detail }
      }
      if (result.status === 403) {
        return { verdict: 'untrusted', status: 403, detail: '宿主拒绝：Host 不受信，或 Origin 与 Host 不同源（--trusted-host / publicUrl 决定）' }
      }
      if (result.status === 401) {
        return { verdict: 'trusted', status: 401, detail: '宿主信任通过；401 只表示这次探测没有登录凭据' }
      }
      if (result.status === 200) return { verdict: 'trusted', status: 200, detail: '宿主放行且返回了健康检查' }
      return { verdict: 'unknown', status: result.status, detail: `宿主返回了未预期的状态 ${String(result.status)}` }
    }

    /**
     * What the plugin's own fallback fence would answer for the same pair on a
     * loopback peer. Informational when the host layer decides first.
     * @param {string} host
     * @param {string} origin
     * @returns {{ accepted: boolean, status: number | null, code: string, verdict: string, hint: string }}
     */
    function pluginVerdict(host, origin) {
      const headers = { host }
      if (origin.length > 0) headers.origin = origin
      const decision = evaluateFallbackTrust({
        headers,
        remoteAddress: '127.0.0.1',
        encrypted: false,
        allowedOrigins: configuredOrigins,
      })
      const copy = ACCESS_CODES[decision.code] ?? { verdict: decision.code, hint: '' }
      return {
        accepted: decision.status === undefined,
        status: decision.status ?? null,
        code: decision.code,
        verdict: copy.verdict,
        hint: copy.hint,
      }
    }

    const probeResults = []
    for (const candidate of probes) {
      probeResults.push({
        host: util.redact(candidate.host, MAX_AUTHORITY),
        origin: util.redact(candidate.origin, MAX_AUTHORITY),
        hostLayer: await hostVerdict(candidate.host, candidate.origin),
        pluginLayer: pluginVerdict(candidate.host, candidate.origin),
      })
    }

    const trail = Array.isArray(core.accessTrail) ? core.accessTrail.slice(-MAX_RECENT).reverse() : []
    const recent = trail.map((entry) => {
      const code = typeof entry.code === 'string' ? entry.code : ''
      const copy = ACCESS_CODES[code]
      return {
        at: typeof entry.at === 'number' ? new Date(entry.at).toISOString() : null,
        method: util.redact(entry.method ?? '', 10),
        path: util.redact(entry.path ?? '', 120),
        status: entry.status === 401 || entry.status === 403 ? entry.status : null,
        layer: entry.layer === 'host' ? 'host' : 'plugin',
        code,
        verdict: copy === undefined ? code : copy.verdict,
        hint: copy === undefined ? '' : copy.hint,
        host: util.redact(entry.host ?? '', MAX_AUTHORITY),
        origin: util.redact(entry.origin ?? '', MAX_AUTHORITY),
        site: util.redact(entry.site ?? '', 40),
      }
    })
    const counts = {
      total: recent.length,
      rejected403: recent.filter((entry) => entry.status === 403).length,
      unauthorized401: recent.filter((entry) => entry.status === 401).length,
      allowed: recent.filter((entry) => entry.status === null).length,
    }

    /** @type {string[]} */
    const notes = []
    if (!hostLayerAvailable) notes.push('插件未提供宿主层探测：以下判定来自插件自己的 fence，仅供排障参考')
    if (probes.length > 0) notes.push('探测是通过本机回环向同一监听发起的一次真实请求，因此结论就是部署当前的宿主层判定')
    if (configuredOrigins.length === 0) {
      notes.push('allowedOrigins 为空：插件只接受与其监听地址同源、同 Host 的页面请求')
    }
    notes.push('宿主层信任由启动参数决定（--trusted-host / publicUrl）；插件白名单只影响插件自己的 fence')

    return {
      available: true,
      enforcement: hostLayerAvailable ? 'host-connection' : 'plugin-fallback',
      configured: configuredOrigins.map((origin) => {
        let parsed = null
        try {
          parsed = new URL(origin)
        } catch {
          parsed = null
        }
        return {
          origin: util.redact(origin, MAX_AUTHORITY),
          authority: parsed === null ? null : util.redact(parsed.host, MAX_AUTHORITY),
          scheme: parsed === null ? null : parsed.protocol.replace(':', ''),
        }
      }),
      listener,
      advertisedUrl,
      recent,
      counts,
      probes: probeResults,
      notes,
      evaluatedAt: new Date().toISOString(),
    }
  }

  return {
    id: MODULE_ID,
    title: 'nav.health',
    order: MODULE_ORDER,
    requires: [],
    async init() {},
    probe: () => {
      const ctx = core.ctx
      if (ctx === undefined || ctx === null) {
        return { state: 'BLOCKED', detail: '宿主上下文不可用：无法读取插件、设置与兼容性状态' }
      }
      if (typeof ctx.get !== 'function') {
        return { state: 'BLOCKED', detail: '宿主上下文缺少 ctx.get()：无法读取宿主服务' }
      }
      return { state: 'FULL', detail: '' }
    },
    methods: {
      /** Plugin rows from `pluginManager.listPlugins()`, plus load-breaking anomalies and informational counts. */
      'health.plugins': (params) => pluginsMethod(params),
      /** Redacted settings metadata only; `schema`/`value`/`base`/`user` never leave the module. */
      'health.settings': (params) => settingsMethod(params),
      /** Static scan of client bundles for literal `settings.section` registrations. */
      'health.sections': (params) => sectionsMethod(params),
      /** Declared-vs-running comparison across pluginManager and configEditor. */
      'health.drift': (params) => driftMethod(params),
      /** Compatibility verdict, preferring `core.compatibility.current()`. */
      'health.compat': (params) => compatMethod(params),
      /** Access fence: configured origins, host-layer verdict and recent decisions. */
      'health.origins': (params) => originsMethod(params),
      /** One concurrent aggregate over the four probes, plus the worst section. */
      'health.summary': (params) => summaryMethod(params),
    },
  }
}
