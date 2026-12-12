/**
 * Host compatibility layer. One verdict decides how far the plugin may go on
 * the host it is running on: the DSH version (parsed, compared, bounded by the
 * supported and the measured windows), the capabilities every feature module
 * needs, and an explicit read-only fallback when the version cannot be proven.
 *
 * The layer never throws on a host fact: an unparsable version, an absent
 * service, or a missing manifest each degrade the verdict with a readable
 * reason. `evaluate` is pure and cheap, so `/health`, diagnostics, and the
 * write gate can all reuse the same answer instead of agreeing separately.
 *
 * @module dsh-agent-control-center/core/compat
 */
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'

/* ------------------------------------------------------------------------- */
/* Version windows                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Lowest DSH version the compatibility layer reasons about. It is deliberately
 * lower than the declared `engines.dsh` floor (DECLARED_MIN): an installation
 * that bypassed the host's own requirement check (version exemption, source
 * run) still gets a verdict instead of an assumption.
 */
export const MIN_SUPPORTED = '0.2.0'

/** DSH versions the plugin has actually been exercised against. */
export const TESTED = Object.freeze([
  '0.2.2-rc.5',
  // Exercised end to end on 0.2.3-alpha.3: the tools registry surface was renamed
  // (`definitions`/`schemas` → `getAll`/`get`) and `connection.requestRejection`
  // became `admit(request)`; both are read through adapters now.
  '0.2.3-alpha.3',
  // Measured by `scripts/compat-matrix.mjs` against a real host, not by reading
  // release notes: 0.2.3-alpha.4 and 0.3.0-alpha.1 answer the same capability set.
  '0.2.3-alpha.4',
  '0.3.0-alpha.1',
])


/** Lower bound declared in `package.json` (`dsh.compatibility.dsh` / `engines.dsh`). */
export const DECLARED_MIN = '0.2.1-rc.1'

/** Exclusive upper bound declared in `package.json`; this major-line is unmeasured. */
export const DECLARED_MAX = '0.3.0'

/** Capabilities reported by {@link createCaps}; one namespace, no method table here. */
export const CAPABILITY_NAMES = Object.freeze([
  'fs',
  'sessionQuery',
  'sessionPersistence',
  'sessionProjections',
  'workspaceRegistry',
  'workspaceController',
  'workspaceFiles',
  'tools',
  'settings',
  'credentials',
  'configEditor',
  'agentPresets',
  'agents',
  'tokenMeter',
  'workingDirectory',
  'pluginManager',
  'storage',
  'webServer',
  'connection',
  'commands',
  'systemPrompt',
])

/**
 * @typedef {object} ModuleRequirement
 * @property {ReadonlyArray<string>} required Capabilities the module uses.
 * @property {ReadonlyArray<string>} blocking Subset of `required`; absence blocks the module.
 * @property {ReadonlyArray<string>} hostServices Host services the module reads but `caps` does not cover.
 * @property {string} minVersion Lowest DSH version where the requirement set is known to hold.
 * @property {string} note Why the split between blocking and degradation-only exists.
 */

/**
 * Build one frozen requirement record.
 * @param {{
 *   required: string[],
 *   blocking: string[],
 *   hostServices?: string[],
 *   minVersion?: string,
 *   note: string,
 * }} spec
 * @returns {ModuleRequirement}
 */
function requirement(spec) {
  return Object.freeze({
    required: Object.freeze(spec.required),
    blocking: Object.freeze(spec.blocking),
    hostServices: Object.freeze(spec.hostServices ?? []),
    minVersion: spec.minVersion ?? MIN_SUPPORTED,
    note: spec.note,
  })
}

/**
 * Per-module host dependency matrix. `required` is what the module needs to be
 * fully useful; `blocking` is the subset whose absence removes the module's
 * core function. A requirement outside `blocking` still degrades the module,
 * matching how each module already handles the service being absent.
 * Versions are uniforms at {@link MIN_SUPPORTED}: no earlier host was measured,
 * so a higher per-module floor would be an invented fact.
 */
export const MODULE_REQUIREMENTS = Object.freeze({
  agents: requirement({
    required: ['fs', 'sessionQuery'],
    blocking: ['fs'],
    hostServices: ['sandboxPolicy'],
    note: '写入 AGENTS.md 走宿主 fs 与会话 sandboxPolicy；缺 sessionQuery 只失去按会话派生文件',
  }),
  tools: requirement({
    required: ['tools', 'sessionQuery'],
    blocking: ['tools'],
    note: '工具清单来自 tools.definitions；sessionQuery 只用于用量佐证',
  }),
  sessions: requirement({
    required: ['sessionQuery', 'workspaceRegistry'],
    blocking: ['sessionQuery'],
    note: '归档只读 workspaceRegistry.archivedSessionIds，缺失时归档按钮降级',
  }),
  usage: requirement({
    required: ['sessionQuery', 'sessionPersistence'],
    blocking: ['sessionQuery'],
    note: '实时事件只覆盖本次运行，缺 sessionPersistence 时历史回放与重算降级',
  }),
  meta: requirement({
    required: ['agents', 'agentPresets'],
    blocking: ['agents'],
    note: '缺 agentPresets 时只剩活跃 agent 信息',
  }),
  diagnostics: requirement({
    required: ['fs', 'settings'],
    blocking: [],
    note: '诊断本身是自证模块：任何缺失只减少检查项，不阻断',
  }),
  templates: requirement({
    required: ['fs'],
    blocking: [],
    hostServices: ['sandboxPolicy'],
    note: '模板应用复用 AGENTS.md 保存流程；无 sandboxPolicy 时只读预览',
  }),
  overview: requirement({
    required: [],
    blocking: [],
    note: '总览是纯聚合视图，依赖各模块自身状态',
  }),
  recovery: requirement({
    required: ['sessionQuery', 'sessionPersistence'],
    blocking: ['sessionQuery'],
    note: '中断扫描需要 sessionQuery；无 sessionPersistence 时只看本次运行',
  }),
})

/* ------------------------------------------------------------------------- */
/* Semantic versions (the subset a DSH version string uses)                   */
/* ------------------------------------------------------------------------- */

const VERSION_PATTERN =
  /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/

/**
 * @typedef {object} ParsedVersion
 * @property {number} major
 * @property {number} minor
 * @property {number} patch
 * @property {ReadonlyArray<string | number>} prerelease Empty for a release.
 * @property {ReadonlyArray<string>} build Ignored by comparison, kept for display.
 * @property {string} version Canonical `major.minor.patch[-prerelease]`, build dropped.
 * @property {string} raw The trimmed input.
 */

/** @param {string} text @returns {boolean} */
function hasLeadingZero(text) {
  return text.length > 1 && text.startsWith('0')
}

/**
 * Parse a DSH version string. Accepts a leading `v`, ignores build metadata,
 * and rejects anything outside a strict `major.minor.patch[-prerelease]` form
 * (missing segments, leading zeros, empty identifiers).
 * @param {unknown} text
 * @returns {ParsedVersion | null} `null` when the text is not a version.
 */
export function parseVersion(text) {
  if (typeof text !== 'string') return null
  const raw = text.trim()
  const match = VERSION_PATTERN.exec(raw)
  if (match === null) return null
  const [, major, minor, patch, prereleaseText, buildText] = match
  if (hasLeadingZero(major) || hasLeadingZero(minor) || hasLeadingZero(patch)) return null
  const prerelease = prereleaseText === undefined ? [] : prereleaseText.split('.')
  for (const identifier of prerelease) {
    if (hasLeadingZero(identifier)) return null
  }
  const parsedPrerelease = Object.freeze(
    prerelease.map((identifier) => (/^\d+$/.test(identifier) ? Number(identifier) : identifier)),
  )
  const canonical = `${Number(major)}.${Number(minor)}.${Number(patch)}`
  return Object.freeze({
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: parsedPrerelease,
    build: Object.freeze(buildText === undefined ? [] : buildText.split('.')),
    version: parsedPrerelease.length === 0 ? canonical : `${canonical}-${parsedPrerelease.join('.')}`,
    raw,
  })
}

/**
 * Coerce a version input into a parsed record. Objects are re-parsed through
 * their `version` text rather than trusted field by field.
 * @param {unknown} value
 * @returns {ParsedVersion | null}
 */
function coerceVersion(value) {
  if (typeof value === 'string') return parseVersion(value)
  if (value !== null && typeof value === 'object') {
    const embedded = /** @type {{ version?: unknown }} */ (value).version
    if (typeof embedded === 'string') return parseVersion(embedded)
  }
  return null
}

/**
 * Compare two versions with semver precedence: numeric fields first, then
 * prerelease identifiers (numeric before alphanumeric, shorter prefix first),
 * with build metadata ignored. Accepts strings and {@link ParsedVersion}
 * records.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {-1 | 0 | 1 | null} `null` when either side cannot be parsed
 *   (incomparable); a caller must treat that as "unknown", never as "older".
 */
export function compareVersions(a, b) {
  const left = coerceVersion(a)
  const right = coerceVersion(b)
  if (left === null || right === null) return null
  for (const field of /** @type {const} */ (['major', 'minor', 'patch'])) {
    if (left[field] !== right[field]) return left[field] < right[field] ? -1 : 1
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const leftId = left.prerelease[index]
    const rightId = right.prerelease[index]
    if (leftId === undefined) return -1
    if (rightId === undefined) return 1
    if (leftId === rightId) continue
    const leftNumeric = typeof leftId === 'number'
    const rightNumeric = typeof rightId === 'number'
    if (leftNumeric && rightNumeric) return leftId < rightId ? -1 : 1
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    return /** @type {string} */ (leftId) < /** @type {string} */ (rightId) ? -1 : 1
  }
  return 0
}

/**
 * Highest measured DSH version; versions above it run degraded, never blocked.
 * Computed after {@link compareVersions} exists so a multi-entry {@link TESTED}
 * list does not compare versions before the parser is initialised.
 */
export const MAX_TESTED = TESTED.reduce((highest, version) =>
  compareVersions(version, highest) > 0 ? version : highest,
)

/* ------------------------------------------------------------------------- */
/* Capability normalization                                                   */
/* ------------------------------------------------------------------------- */

/**
 * @typedef {object} CapabilityEntry
 * @property {boolean} present
 * @property {string[]} methods Methods found by the probe.
 * @property {string} [detail] Probe diagnostic, e.g. the list of missing methods.
 */

/**
 * Recognize one capability value from any of the representations in use:
 * `{present, methods, detail}` (the caps table), a boolean, an array of method
 * names, `{available}` (module-level probes), or a bare service value.
 * @param {unknown} value
 * @returns {CapabilityEntry}
 */
function describeCapability(value) {
  if (value === null || value === undefined) return { present: false, methods: [] }
  if (typeof value === 'boolean') return { present: value, methods: [] }
  if (typeof value === 'function') return { present: true, methods: [] }
  if (Array.isArray(value)) {
    return { present: value.length > 0, methods: value.filter((entry) => typeof entry === 'string') }
  }
  if (typeof value === 'object') {
    const candidate = /** @type {Record<string, unknown>} */ (value)
    const methods = Array.isArray(candidate.methods)
      ? candidate.methods.filter((entry) => typeof entry === 'string')
      : []
    if (typeof candidate.present === 'boolean') {
      return {
        present: candidate.present,
        methods,
        ...(typeof candidate.detail === 'string' ? { detail: candidate.detail } : {}),
      }
    }
    if (typeof candidate.available === 'boolean') return { present: candidate.available, methods }
    return { present: true, methods }
  }
  return { present: false, methods: [] }
}

/**
 * Normalize a capability source into `{ name: {present, methods} }`. Accepted
 * sources: the caps table snapshot, a caps instance (anything with `get`), an
 * array of present names, a `Map`, or a plain object of any value accepted by
 * {@link describeCapability}. Entries not reported stay absent; names outside
 * {@link CAPABILITY_NAMES} are kept so module-level host services can ride
 * along.
 * @param {unknown} input
 * @returns {Record<string, CapabilityEntry>}
 */
export function normalizeCapabilities(input) {
  /** @type {Record<string, CapabilityEntry>} */
  const out = {}
  if (input === null || input === undefined) return out
  if (typeof input === 'object' && typeof (/** @type {{ get?: unknown }} */ (input).get) === 'function') {
    const source = /** @type {{ get(name: string): unknown }} */ (input)
    for (const name of CAPABILITY_NAMES) {
      let value
      try {
        value = source.get(name)
      } catch {
        value = undefined
      }
      out[name] = describeCapability(value)
    }
    return out
  }
  if (Array.isArray(input)) {
    for (const name of input) {
      if (typeof name === 'string') out[name] = { present: true, methods: [] }
    }
    return out
  }
  if (input instanceof Map) {
    for (const [name, value] of input) {
      if (typeof name === 'string') out[name] = describeCapability(value)
    }
    return out
  }
  if (typeof input === 'object') {
    for (const [name, value] of Object.entries(input)) out[name] = describeCapability(value)
  }
  return out
}

/**
 * Check one host service without touching `caps` (which knows only its own
 * table). An absent or throwing service is reported absent, never thrown.
 * @param {{ get?: (name: string) => unknown } | undefined} ctx
 * @param {string} name
 * @returns {boolean}
 */
export function hasHostService(ctx, name) {
  if (ctx === undefined || ctx === null || typeof ctx.get !== 'function') return false
  try {
    const value = ctx.get(name)
    return value !== undefined && value !== null
  } catch {
    return false
  }
}

/**
 * Probe every host service the matrix names but `caps` does not cover (today:
 * `sandboxPolicy`). Callers pass the result to {@link evaluate} as
 * `hostServices`.
 * @param {{ get?: (name: string) => unknown } | undefined} ctx
 * @param {Readonly<Record<string, ModuleRequirement>>} [requirements]
 * @returns {Record<string, boolean>}
 */
export function probeHostServices(ctx, requirements = MODULE_REQUIREMENTS) {
  /** @type {Record<string, boolean>} */
  const out = {}
  for (const spec of Object.values(requirements)) {
    for (const name of spec.hostServices) out[name] = hasHostService(ctx, name)
  }
  return out
}

/* ------------------------------------------------------------------------- */
/* Verdict                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * @typedef {object} Reason
 * @property {string} code Stable machine code (`version-unknown`, `modules-blocked`, …).
 * @property {'info' | 'warn' | 'error'} severity
 * @property {string} text Readable, user-facing explanation.
 */

/**
 * @typedef {object} ModuleVerdict
 * @property {string} id Module id, as in the plugin manifest.
 * @property {'full' | 'degraded' | 'blocked'} state
 * @property {{ required: ReadonlyArray<string>, blocking: ReadonlyArray<string> }} requirement
 * @property {string[]} missing Required capabilities the host did not report.
 * @property {string[]} missingBlocking Blocking capabilities among `missing`.
 * @property {string[]} missingHostServices Host services reported absent.
 * @property {string} minVersion
 * @property {boolean | null} versionOk `false` when the host version is below the module floor; `null` when unknown.
 */

/**
 * Read a version argument: a string, a `{version, source}` record (as returned
 * by {@link detectVersion}), a {@link ParsedVersion}, or nothing.
 * @param {unknown} value
 * @returns {{ text: string | null, source: string | null }}
 */
function readVersionArgument(value) {
  if (value === null || value === undefined) return { text: null, source: null }
  if (typeof value === 'string') return { text: value, source: null }
  if (typeof value === 'object') {
    const candidate = /** @type {{ version?: unknown, source?: unknown }} */ (value)
    return {
      text: typeof candidate.version === 'string' ? candidate.version : null,
      source: typeof candidate.source === 'string' ? candidate.source : null,
    }
  }
  return { text: null, source: null }
}

/**
 * @typedef {object} Verdict
 * @property {'full' | 'degraded' | 'unsupported'} level
 * @property {string | null} version Canonical version, or the raw unparsable text.
 * @property {string | null} versionSource Source name from {@link detectVersion}.
 * @property {boolean} versionKnown
 * @property {boolean} tested True only for a version in {@link TESTED}.
 * @property {boolean} readOnly Withhold writes: the version is unproven or out of the declared range.
 * @property {ModuleVerdict[]} modules One entry per module in the matrix order.
 * @property {Reason[]} reasons Empty only for a full verdict.
 * @property {{ total: number, present: string[], missing: string[] }} capabilities
 * @property {{ minSupported: string, maxTested: string, declaredMin: string, declaredMax: string, tested: ReadonlyArray<string> }} limits
 */

/**
 * Evaluate the host against the compatibility matrix. Pure and cheap: every
 * call re-reads the capability answer, so boot order and late-mounted services
 * are handled by re-invoking it from `/health`.
 * @param {{
 *   version?: unknown,
 *   versionSource?: string,
 *   capabilities?: unknown,
 *   hostServices?: Record<string, boolean>,
 *   requirements?: Readonly<Record<string, ModuleRequirement>>,
 * }} [options]
 * @returns {Verdict}
 */
export function evaluate(options = {}) {
  const requirements = options.requirements ?? MODULE_REQUIREMENTS
  const versionArgument = readVersionArgument(options.version)
  const parsed = coerceVersion(versionArgument.text)
  const versionKnown = parsed !== null
  const versionText = parsed !== null ? parsed.version : versionArgument.text
  const source = typeof options.versionSource === 'string' ? options.versionSource : versionArgument.source
  const capabilities = normalizeCapabilities(options.capabilities)
  const hostServices = options.hostServices ?? {}
  /** @type {Reason[]} */
  const reasons = []
  /** @param {string} code @param {Reason['severity']} severity @param {string} text */
  const addReason = (code, severity, text) => {
    reasons.push({ code, severity, text })
  }

  const presentCapabilities = CAPABILITY_NAMES.filter((name) => capabilities[name]?.present === true)
  const missingCapabilities = CAPABILITY_NAMES.filter((name) => capabilities[name]?.present !== true)
  const tested = versionKnown && TESTED.some((version) => compareVersions(parsed, version) === 0)

  let readOnly = false
  let belowMinimum = false
  if (!versionKnown) {
    readOnly = true
    addReason(
      'version-unknown',
      'warn',
      versionText === null
        ? '宿主 DSH 版本未知：按只读降级运行，写入类操作默认关闭'
        : `无法解析宿主版本「${versionText}」：按只读降级运行，写入类操作默认关闭`,
    )
  } else if (compareVersions(parsed, MIN_SUPPORTED) < 0) {
    belowMinimum = true
    readOnly = true
    addReason('version-below-minimum', 'error', `宿主版本 ${parsed.version} 低于最低支持版本 ${MIN_SUPPORTED}：插件不可用`)
  } else {
    if (compareVersions(parsed, DECLARED_MIN) < 0) {
      addReason(
        'version-below-declared',
        'warn',
        `宿主版本 ${parsed.version} 低于声明下限 ${DECLARED_MIN}（仅经由宿主版本豁免时才可能出现）`,
      )
    }
    if (compareVersions(parsed, DECLARED_MAX) >= 0) {
      readOnly = true
      addReason(
        'version-above-declared',
        'warn',
        `宿主版本 ${parsed.version} 超出声明的支持范围（< ${DECLARED_MAX}）：按只读降级运行，请先确认上游 API 变化`,
      )
    } else if (compareVersions(parsed, MAX_TESTED) > 0) {
      addReason(
        'version-above-tested',
        'warn',
        `宿主版本 ${parsed.version} 高于实测上限 ${MAX_TESTED}：按降级运行，写入前请先运行诊断`,
      )
    } else if (!tested) {
      addReason(
        'version-untested',
        'info',
        `宿主版本 ${parsed.version} 在支持范围内但未实测（实测：${TESTED.join('、')}）：按降级运行`,
      )
    }
  }

  if (presentCapabilities.length === 0) {
    addReason('capabilities-empty', 'error', '宿主未提供任何已探测能力：插件整体不可用（只读）')
  }

  /** @type {ModuleVerdict[]} */
  const modules = []
  for (const [id, spec] of Object.entries(requirements)) {
    const missing = spec.required.filter((name) => capabilities[name]?.present !== true)
    const missingBlocking = spec.blocking.filter((name) => capabilities[name]?.present !== true)
    const missingHostServices = spec.hostServices.filter((name) => hostServices[name] === false)
    const versionOk = versionKnown ? compareVersions(parsed, spec.minVersion) >= 0 : null
    const state =
      versionOk === false || missingBlocking.length > 0
        ? 'blocked'
        : missing.length > 0 || missingHostServices.length > 0
          ? 'degraded'
          : 'full'
    modules.push({
      id,
      state,
      requirement: { required: spec.required, blocking: spec.blocking },
      missing,
      missingBlocking,
      missingHostServices,
      minVersion: spec.minVersion,
      versionOk,
    })
  }

  const blocked = modules.filter((module) => module.state === 'blocked')
  const degraded = modules.filter((module) => module.state === 'degraded')
  if (blocked.length > 0) {
    const causes = blocked.map((module) =>
      module.missingBlocking.length > 0
        ? `${module.id}（缺少 ${module.missingBlocking.join('、')}）`
        : `${module.id}（版本 < ${module.minVersion}）`,
    )
    addReason('modules-blocked', 'warn', `模块不可用：${causes.join('；')}`)
  }
  if (degraded.length > 0) {
    addReason('modules-degraded', 'info', `模块降级：${degraded.map((module) => module.id).join('、')}`)
  }

  /** @type {Verdict['level']} */
  let level
  if (belowMinimum) level = 'unsupported'
  else if (presentCapabilities.length === 0) level = 'unsupported'
  else if (modules.length > 0 && blocked.length === modules.length) level = 'unsupported'
  else if (!tested || readOnly || blocked.length > 0 || degraded.length > 0) level = 'degraded'
  else level = 'full'
  if (level === 'unsupported') readOnly = true

  return {
    level,
    version: versionText,
    versionSource: source,
    versionKnown,
    tested,
    readOnly,
    modules,
    reasons,
    capabilities: {
      total: CAPABILITY_NAMES.length,
      present: presentCapabilities,
      missing: missingCapabilities,
    },
    limits: {
      minSupported: MIN_SUPPORTED,
      maxTested: MAX_TESTED,
      declaredMin: DECLARED_MIN,
      declaredMax: DECLARED_MAX,
      tested: TESTED,
    },
  }
}

/* ------------------------------------------------------------------------- */
/* Version detection                                                          */
/* ------------------------------------------------------------------------- */

/** Where {@link detectVersion} found the running version, in probe order. */
export const VERSION_SOURCE = Object.freeze({
  /** `ctx.get('profileContext').installAnchor` — the running DSH package manifest. */
  PROFILE_CONTEXT: 'profileContext',
  /** `process.argv[1]` resolved to the `@deepseek-ai/dsh` package manifest. */
  PROCESS_ENTRY: 'process-entry',
  /** `DSH_INSTALL_DIR/package.json` or its bundled `node_modules/@deepseek-ai/dsh`. */
  INSTALL_DIR: 'DSH_INSTALL_DIR',
  /** Module-resolution of `@deepseek-ai/dsh/package.json` from this plugin. */
  MODULE_RESOLUTION: 'module-resolution',
  /** No source produced a version. */
  UNKNOWN: 'unknown',
})

/**
 * @typedef {object} VersionAttempt
 * @property {string} source
 * @property {string | null} path Candidate manifest path.
 * @property {string | null} version Version read there, when valid.
 * @property {string | null} error Why the candidate produced no version.
 */

/**
 * @typedef {object} VersionDetection
 * @property {string | null} version Manifest version at the first successful source.
 * @property {string} source One of {@link VERSION_SOURCE}.
 * @property {string | null} path Manifest the version came from.
 * @property {VersionAttempt[]} attempts Every probe, in order, with its outcome.
 * @property {string[]} warnings Human-readable notes for diagnostics.
 */

/** @param {unknown} error @returns {string} */
function errorText(error) {
  const code = /** @type {{ code?: unknown, message?: unknown }} */ (error)?.code
  if (typeof code === 'string') return code
  const message = /** @type {{ message?: unknown }} */ (error)?.message
  return typeof message === 'string' ? message.slice(0, 120) : String(error).slice(0, 120)
}

/** Package names that carry the running DSH version (CLI or a lockstep @deepseek-ai/dsh-*). */
const DSH_PACKAGE_NAME = /^(@deepseek-ai\/)?dsh($|[-/])/

/**
 * Parse one manifest and return its version, optionally refusing a manifest
 * whose `name` is not a DSH package (a heuristic path may point at an unrelated
 * project root).
 * @param {string} text
 * @param {boolean} strictName
 * @returns {{ version: string } | { error: string }}
 */
function readManifest(text, strictName) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { error: '清单不是合法 JSON' }
  }
  if (parsed === null || typeof parsed !== 'object') return { error: '清单不是 JSON 对象' }
  const manifest = /** @type {{ name?: unknown, version?: unknown }} */ (parsed)
  if (strictName && !(typeof manifest.name === 'string' && DSH_PACKAGE_NAME.test(manifest.name))) {
    return { error: `清单 name「${typeof manifest.name === 'string' ? manifest.name : '缺失'}」不是 DSH 包` }
  }
  if (typeof manifest.version !== 'string') return { error: '清单缺少 version 字段' }
  if (parseVersion(manifest.version) === null) return { error: `清单 version「${manifest.version}」不是合法版本` }
  return { version: manifest.version }
}

/**
 * Resolve the running DSH version from the host, in probe order: the
 * `profileContext` host service, the process entry (`argv[1]`), the
 * `DSH_INSTALL_DIR` environment variable, then module resolution. Never
 * throws: every failure becomes an entry in `attempts` and the caller gets
 * `version: null` with `source: 'unknown'`.
 * @param {{
 *   ctx?: { get?: (name: string) => unknown },
 *   env?: Record<string, string | undefined>,
 *   argv?: ReadonlyArray<string>,
 *   readText?: (target: string) => string | Promise<string>,
 * }} [options]
 * @returns {Promise<VersionDetection>}
 */
export async function detectVersion(options = {}) {
  const ctx = options.ctx
  const env = options.env ?? process.env
  const argv = options.argv ?? process.argv
  const readText = options.readText ?? (async (target) => readFile(target, 'utf8'))
  /** @type {VersionAttempt[]} */
  const attempts = []
  /** @type {Array<{ source: string, path: string, strictName: boolean }>} */
  const candidates = []
  /** @param {string} source @param {string} path @param {boolean} strictName */
  const addCandidate = (source, path, strictName) => {
    if (candidates.some((candidate) => candidate.path === path)) return
    candidates.push({ source, path, strictName })
  }

  let profileContext
  try {
    profileContext = typeof ctx?.get === 'function' ? ctx.get('profileContext') : undefined
  } catch (error) {
    attempts.push({ source: VERSION_SOURCE.PROFILE_CONTEXT, path: null, version: null, error: errorText(error) })
    profileContext = undefined
  }
  const installAnchor = /** @type {{ installAnchor?: unknown }} */ (profileContext)?.installAnchor
  if (typeof installAnchor === 'string' && installAnchor.length > 0) {
    // The host hands over its own running manifest; no name heuristic applies.
    addCandidate(VERSION_SOURCE.PROFILE_CONTEXT, installAnchor, false)
  } else if (profileContext === undefined) {
    attempts.push({
      source: VERSION_SOURCE.PROFILE_CONTEXT,
      path: null,
      version: null,
      error: typeof ctx?.get === 'function' ? '宿主未挂载 profileContext' : 'ctx 不可用',
    })
  } else {
    attempts.push({
      source: VERSION_SOURCE.PROFILE_CONTEXT,
      path: null,
      version: null,
      error: 'profileContext 没有 installAnchor',
    })
  }

  const entry = Array.isArray(argv) && typeof argv[1] === 'string' ? argv[1] : ''
  if (entry.length > 0 && path.isAbsolute(entry)) {
    const entryDir = path.dirname(entry)
    addCandidate(VERSION_SOURCE.PROCESS_ENTRY, path.resolve(entryDir, '..', 'package.json'), true)
    addCandidate(
      VERSION_SOURCE.PROCESS_ENTRY,
      path.resolve(entryDir, '..', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
      true,
    )
  } else {
    attempts.push({
      source: VERSION_SOURCE.PROCESS_ENTRY,
      path: null,
      version: null,
      error: entry.length === 0 ? 'argv 没有可用的入口路径' : '入口路径不是绝对路径',
    })
  }

  const installDir = typeof env.DSH_INSTALL_DIR === 'string' ? env.DSH_INSTALL_DIR : ''
  if (installDir.length > 0) {
    // The install root manifest may be a private manifest without a name or
    // version; the bundled DSH package is the authoritative one.
    addCandidate(VERSION_SOURCE.INSTALL_DIR, path.join(installDir, 'package.json'), false)
    addCandidate(
      VERSION_SOURCE.INSTALL_DIR,
      path.join(installDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
      true,
    )
  } else {
    attempts.push({
      source: VERSION_SOURCE.INSTALL_DIR,
      path: null,
      version: null,
      error: '环境变量 DSH_INSTALL_DIR 未设置',
    })
  }

  try {
    const require = createRequire(import.meta.url)
    for (const specifier of ['@deepseek-ai/dsh/package.json', '@deepseek-ai/dsh-app-boot/package.json']) {
      try {
        addCandidate(VERSION_SOURCE.MODULE_RESOLUTION, require.resolve(specifier), false)
      } catch (error) {
        attempts.push({ source: VERSION_SOURCE.MODULE_RESOLUTION, path: specifier, version: null, error: errorText(error) })
      }
    }
  } catch (error) {
    attempts.push({ source: VERSION_SOURCE.MODULE_RESOLUTION, path: null, version: null, error: errorText(error) })
  }

  /** @type {{ version: string, source: string, path: string } | null} */
  let found = null
  for (const candidate of candidates) {
    let text
    try {
      text = await readText(candidate.path)
    } catch (error) {
      attempts.push({ source: candidate.source, path: candidate.path, version: null, error: errorText(error) })
      continue
    }
    const manifest = readManifest(String(text), candidate.strictName)
    if ('error' in manifest) {
      attempts.push({ source: candidate.source, path: candidate.path, version: null, error: manifest.error })
      continue
    }
    attempts.push({ source: candidate.source, path: candidate.path, version: manifest.version, error: null })
    found = { version: manifest.version, source: candidate.source, path: candidate.path }
    break
  }

  /** Probe order, so a later unread candidate never reads as an earlier failure. */
  const sourceOrder = Object.values(VERSION_SOURCE)
  attempts.sort((left, right) => sourceOrder.indexOf(left.source) - sourceOrder.indexOf(right.source))

  /** @type {string[]} */
  const warnings = []
  if (found === null) warnings.push('未找到可读的宿主版本清单：兼容层按未知版本（只读）处理')
  return {
    version: found === null ? null : found.version,
    source: found === null ? VERSION_SOURCE.UNKNOWN : found.source,
    path: found === null ? null : found.path,
    attempts,
    warnings,
  }
}

/* ------------------------------------------------------------------------- */
/* Monitor                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Wire the layer into the plugin: detect the version once, then answer with a
 * fresh {@link evaluate} on every read (capabilities mount after activation,
 * so a verdict computed at boot must not stick).
 * @param {{
 *   ctx?: { get?: (name: string) => unknown },
 *   caps: { snapshot?: () => unknown },
 *   requirements?: Readonly<Record<string, ModuleRequirement>>,
 *   log?: (message: string) => void,
 *   env?: Record<string, string | undefined>,
 *   argv?: ReadonlyArray<string>,
 *   readText?: (target: string) => string | Promise<string>,
 * }} options
 * @returns {{
 *   ensure: () => Promise<VersionDetection>,
 *   current: () => Verdict,
 * }}
 */
export function createCompatibility(options) {
  const { ctx, caps, requirements = MODULE_REQUIREMENTS } = options
  const log = options.log ?? (() => {})
  /** @type {VersionDetection | null} */
  let detection = null
  /** @type {Promise<VersionDetection> | null} */
  let pending = null

  async function ensure() {
    if (detection !== null) return detection
    if (pending === null) {
      pending = detectVersion({ ctx, env: options.env, argv: options.argv, readText: options.readText })
        .then((value) => {
          detection = value
          if (value.version === null) log('host version unknown: compatibility runs read-only')
          else log(`host version ${value.version} (source: ${value.source})`)
          return value
        })
        .catch((error) => {
          detection = {
            version: null,
            source: VERSION_SOURCE.UNKNOWN,
            path: null,
            attempts: [],
            warnings: [`版本探测失败：${errorText(error)}`],
          }
          log(`host version detection failed: ${errorText(error)}`)
          return detection
        })
    }
    return pending
  }

  function current() {
    const capabilities = typeof caps?.snapshot === 'function' ? caps.snapshot() : caps
    return evaluate({
      version: detection === null ? null : detection,
      versionSource: detection === null ? undefined : detection.source,
      capabilities,
      hostServices: probeHostServices(ctx, requirements),
      requirements,
    })
  }

  return { ensure, current }
}
