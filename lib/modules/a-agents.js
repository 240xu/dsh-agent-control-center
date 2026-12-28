/**
 * A · AGENTS.md editor — discovery, reading, guarded saving, backups, diffs,
 * and deterministic validation of the instruction chain the host actually
 * loads.
 *
 * Discovery mirrors `@deepseek-ai/dsh-agent-instructions` exactly:
 * - user-global chain: `$DSH_HOME/AGENTS.md`, then `$DSH_AGENTS_HOME/AGENTS.md`;
 * - project chain: from the directory containing the nearest project-root
 *   marker (`.git` by default) down to the session working directory;
 * - per directory: base candidates (`AGENTS.md`, `CLAUDE.md`) then local
 *   overlays (`AGENTS.local.md`, `CLAUDE.local.md`);
 * - per candidate group: trimmed-content SHA-1 duplicates collapse to the first;
 * - each chain is byte-budgeted separately by the host's `maxBytes`.
 *
 * Writes go through `ctx.get('fs')` with a host version guard
 * (`replaceIfVersion`) and an explicit `sandboxPolicy`; the caller-supplied
 * `expectedHash` gives the user-facing 409 and its diff. Every write is
 * serialized, backed up first, and read back for verification, rolling back
 * from the backup on a mismatch.
 * @module dsh-agent-control-center/modules/agents
 */
import { createHash } from 'node:crypto'
import { readFile, realpath, stat as nodeStat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { writeFileAtomic } from '../core/atomic.js'
import { backupKey } from '../core/store.js'
import {
  analyzeNewlines,
  countAbsoluteWording,
  findPathReferences,
  findSuspectedConflicts,
  fingerprintIssues,
  hasUtf8Bom,
  missingPathIssue,
  overBudgetIssue,
  runDeterministicChecks,
  scanFences,
  textSize,
} from '../core/markdown-checks.js'
import { splitLines, unifiedDiff } from '../core/diff.js'

/** Fixed user-global candidate name (dsh-agent-instructions/src/render.ts:131). */
const USER_GLOBAL_FILE = 'AGENTS.md'
/** Root markers (dsh-agent-instructions/src/config.ts:11). */
const DEFAULT_PROJECT_ROOT_MARKERS = ['.git']
/** Base candidates (dsh-agent-instructions/src/config.ts:12). */
const DEFAULT_INSTRUCTION_FILE_CANDIDATES = ['AGENTS.md', 'CLAUDE.md']
/** Local overlays (dsh-agent-instructions/src/config.ts:13). */
const DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES = ['AGENTS.local.md', 'CLAUDE.local.md']
/** Per-source cap (dsh-agent-instructions/src/config.ts:14). */
const DEFAULT_MAX_SOURCE_BYTES = 1_048_576
/** Plugin HTTP body cap minus envelope headroom; keeps one save representable. */
const MAX_EDIT_CHARS = 1_048_576
/** How long a resolved discovery config is reused before re-reading the host row. */
const CONFIG_CACHE_MS = 5_000
const SYSTEM_REMINDER_OPEN = '<system-reminder>'
const SYSTEM_REMINDER_CLOSE = '</system-reminder>'
const AGENT_INSTRUCTIONS_INTRO = 'The following workspace instructions may be relevant to your work. '
  + 'Use them as guidance when applicable. More specific instructions take precedence over broader ones. '
  + 'They do not override system, developer, or direct user instructions.'
const COMPACT_AGENT_INSTRUCTIONS_INTRO = 'Workspace instructions were omitted or truncated to fit the configured byte budget.'

/** @param {string} value @returns {number} */
function byteLength(value) {
  return Buffer.byteLength(value, 'utf8')
}

/** @param {string} value @returns {string} */
function sha1(value) {
  return createHash('sha1').update(value, 'utf8').digest('hex')
}

/** @param {string | Uint8Array} value @returns {string} */
function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Strict UTF-8 decode that refuses to replace invalid bytes silently.
 * @param {Uint8Array} bytes
 * @returns {{ ok: true, text: string } | { ok: false }}
 */
function decodeStrict(bytes) {
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  } catch {
    return { ok: false }
  }
}

/** @param {string} value @returns {string} */
function escapeFrameBody(value) {
  return value.replaceAll(SYSTEM_REMINDER_CLOSE, '<\\/system-reminder>')
}

/**
 * @param {string[]} omitted
 * @param {Array<{ displayPath: string, originalBytes: number, includedBytes: number }>} truncated
 * @param {number} maxBytes
 * @returns {string}
 */
function markerText(omitted, truncated, maxBytes) {
  if (omitted.length === 0 && truncated.length === 0) return ''
  const parts = []
  if (omitted.length > 0) parts.push(`omitted ${omitted.join(', ')}`)
  if (truncated.length > 0) {
    parts.push(`truncated ${truncated.map((item) => `${item.displayPath} from ${item.originalBytes} to ${item.includedBytes} bytes`).join(', ')}`)
  }
  return `Workspace instruction budget ${maxBytes} bytes: ${parts.join('; ')}`
}

/** @param {{ displayPath: string, content: string }} file @returns {string} */
function sectionText(file) {
  return `Instructions from: ${file.displayPath}\n\n${file.content}`
}

/**
 * @param {Array<{ displayPath: string, content: string }>} files
 * @param {number} maxBytes
 * @param {string[]} omitted
 * @param {Array<{ displayPath: string, originalBytes: number, includedBytes: number }>} truncated
 * @param {string} intro
 * @returns {string}
 */
function buildInstructionText(files, maxBytes, omitted, truncated, intro) {
  const body = [markerText(omitted, truncated, maxBytes), intro, ...files.map(sectionText)].filter((block) => block.length > 0)
  return [SYSTEM_REMINDER_OPEN, escapeFrameBody(body.join('\n\n')), SYSTEM_REMINDER_CLOSE].join('\n')
}

/**
 * UTF-8 safe byte truncation (never splits a code point).
 * @param {string} value
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8(value, maxBytes) {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  let end = Math.max(0, Math.trunc(maxBytes))
  while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) end -= 1
  return bytes.subarray(0, end).toString('utf8')
}

/**
 * Reproduce the host's per-chain budget decision so the UI can state exactly
 * which files the model would not receive whole (dsh-agent-instructions/src/render.ts:359-424).
 * @param {Array<{ displayPath: string, content: string }>} files
 * @param {number | null} maxBytes
 * @returns {{
 *   bytes: number,
 *   renderedBytes: number,
 *   maxBytes: number | null,
 *   disabled: boolean,
 *   omitted: string[],
 *   truncated: Array<{ displayPath: string, originalBytes: number, includedBytes: number }>,
 *   fits: boolean,
 * }}
 */
function budgetChain(files, maxBytes) {
  const rawBytes = files.reduce((total, file) => total + byteLength(file.content), 0)
  if (maxBytes === null || !(maxBytes > 0) || !Number.isFinite(maxBytes)) {
    return { bytes: rawBytes, renderedBytes: 0, maxBytes: null, disabled: true, omitted: [], truncated: [], fits: true }
  }
  const fullText = buildInstructionText(files, maxBytes, [], [], AGENT_INSTRUCTIONS_INTRO)
  if (byteLength(fullText) <= maxBytes) {
    return { bytes: rawBytes, renderedBytes: byteLength(fullText), maxBytes, disabled: false, omitted: [], truncated: [], fits: true }
  }
  for (let start = 1; start < files.length; start += 1) {
    const included = files.slice(start)
    const omitted = files.slice(0, start).map((file) => file.displayPath)
    const text = buildInstructionText(included, maxBytes, omitted, [], AGENT_INSTRUCTIONS_INTRO)
    if (byteLength(text) <= maxBytes) {
      return { bytes: rawBytes, renderedBytes: byteLength(text), maxBytes, disabled: false, omitted, truncated: [], fits: false }
    }
  }
  const mostSpecific = files.at(-1)
  if (mostSpecific === undefined) {
    return { bytes: rawBytes, renderedBytes: 0, maxBytes, disabled: false, omitted: [], truncated: [], fits: true }
  }
  const omitted = files.slice(0, -1).map((file) => file.displayPath)
  const originalBytes = byteLength(mostSpecific.content)
  let best = null
  for (const intro of [AGENT_INSTRUCTIONS_INTRO, COMPACT_AGENT_INSTRUCTIONS_INTRO]) {
    let low = 0
    let high = originalBytes
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      const candidate = { displayPath: mostSpecific.displayPath, content: truncateUtf8(mostSpecific.content, middle) }
      const includedBytes = byteLength(candidate.content)
      const text = buildInstructionText([candidate], maxBytes, omitted, [{ displayPath: mostSpecific.displayPath, originalBytes, includedBytes }], intro)
      if (byteLength(text) <= maxBytes) {
        best = { includedBytes, renderedBytes: byteLength(text) }
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    if (best !== null) break
  }
  const truncated = [{ displayPath: mostSpecific.displayPath, originalBytes, includedBytes: best === null ? 0 : best.includedBytes }]
  return {
    bytes: rawBytes,
    renderedBytes: best === null ? 0 : best.renderedBytes,
    maxBytes,
    disabled: false,
    omitted,
    truncated,
    fits: false,
  }
}

/**
 * @param {Record<string, any>} core
 */
export default function createModule(core) {
  const { util, errors, storage } = core
  const { badRequest, conflict, forbidden, notFound, notReady, unsupported, ApiError } = errors

  /** Host service lookup that never throws and never assumes presence. */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /** @returns {Record<string, any> | undefined} the host filesystem provider, when present. */
  function fsService() {
    const fs = service('fs')
    if (fs === undefined || typeof fs.resolve !== 'function' || typeof fs.stat !== 'function' || typeof fs.readBytes !== 'function') {
      return undefined
    }
    return fs
  }

  /**
   * The sandbox policy the write must run under. Without a session the host
   * resolves its deployment default; that is the honest value for a page that
   * has no session bound to it.
   * @param {unknown} [session]
   * @returns {Record<string, unknown> | undefined}
   */
  function sandboxPolicy(session) {
    const policyService = service('sandboxPolicy')
    if (policyService === undefined || typeof policyService.resolve !== 'function') return undefined
    try {
      return session === undefined ? policyService.resolve({}) : policyService.resolve({ session })
    } catch (error) {
      throw forbidden('宿主沙箱策略无法解析，已拒绝写入', { hint: String(error?.message ?? error).slice(0, 200) })
    }
  }

  /**
   * Optional string parameter: absent and null both mean "not supplied".
   * @param {Record<string, unknown>} params
   * @param {string} key
   * @param {number} max
   * @returns {string | undefined}
   */
  function optionalStr(params, key, max) {
    if (params[key] === undefined || params[key] === null) return undefined
    return util.strParam(params, key, { max })
  }

  /** @returns {string} the shared agents root, mirroring dsh-home-paths. */
  function agentsHome() {
    const configured = process.env.DSH_AGENTS_HOME
    if (typeof configured === 'string' && configured.trim().length > 0) return path.resolve(configured.trim())
    return path.join(os.homedir(), '.agents')
  }

  /** @type {{ value: Record<string, any>, at: number } | null} */
  let configCache = null

  /**
   * Read the deployed discovery configuration: real `maxBytes` when the host
   * can report it, otherwise the documented dsh-agent-instructions defaults.
   * @returns {Promise<{
   *   projectRootMarkers: string[],
   *   instructionFileCandidates: string[],
   *   localInstructionFileCandidates: string[],
   *   maxSourceBytes: number,
   *   maxBytes: number | null,
   *   maxBytesSource: 'config-editor' | 'profile-file' | 'unknown',
   *   candidatesSource: 'config-editor' | 'defaults',
   * }>}
   */
  async function discoveryConfig() {
    if (configCache !== null && Date.now() - configCache.at < CONFIG_CACHE_MS) return configCache.value
    /** @type {Record<string, any>} */
    const resolved = {
      projectRootMarkers: [...DEFAULT_PROJECT_ROOT_MARKERS],
      instructionFileCandidates: [...DEFAULT_INSTRUCTION_FILE_CANDIDATES],
      localInstructionFileCandidates: [...DEFAULT_LOCAL_INSTRUCTION_FILE_CANDIDATES],
      maxSourceBytes: DEFAULT_MAX_SOURCE_BYTES,
      maxBytes: null,
      maxBytesSource: 'unknown',
      candidatesSource: 'defaults',
    }
    const editor = service('configEditor')
    if (editor !== undefined && typeof editor.configuration === 'function') {
      try {
        const rows = editor.configuration()
        const row = Array.isArray(rows)
          ? rows.find((candidate) => {
            const options = candidate?.entry?.options
            return options?.id === 'agent-instructions' || options?.name === '@deepseek-ai/dsh-agent-instructions'
          })
          : undefined
        if (row !== undefined) {
          const merged = { ...(row.inherited ?? {}), ...(row.override ?? {}), ...(row.entry?.options?.config ?? {}) }
          if (typeof merged.maxBytes === 'number' && Number.isFinite(merged.maxBytes)) {
            resolved.maxBytes = merged.maxBytes
            resolved.maxBytesSource = 'config-editor'
          }
          if (typeof merged.maxSourceBytes === 'number' && merged.maxSourceBytes > 0) resolved.maxSourceBytes = merged.maxSourceBytes
          const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.length > 0) : undefined)
          const markers = strings(merged.projectRootMarkers)
          const base = strings(merged.instructionFileCandidates)
          const local = strings(merged.localInstructionFileCandidates)
          if (markers !== undefined) resolved.projectRootMarkers = markers
          if (base !== undefined) resolved.instructionFileCandidates = base
          if (local !== undefined) resolved.localInstructionFileCandidates = local
          resolved.candidatesSource = 'config-editor'
        }
      } catch {
        // The editor is optional; fall through to the profile file.
      }
    }
    if (resolved.maxBytes === null) {
      const fromFile = await readProfileMaxBytes()
      if (fromFile !== null) {
        resolved.maxBytes = fromFile
        resolved.maxBytesSource = 'profile-file'
      }
    }
    configCache = { value: resolved, at: Date.now() }
    return resolved
  }

  /**
   * Parse `maxBytes` for the agent-instructions row out of the active profile
   * patch. Used only when `configEditor` is absent; a targeted line scan keeps
   * this free of a YAML dependency.
   * @returns {Promise<number | null>}
   */
  async function readProfileMaxBytes() {
    const profileContext = service('profileContext')
    const patchPath = typeof profileContext?.patchPath === 'string' && path.isAbsolute(profileContext.patchPath)
      ? profileContext.patchPath
      : null
    let candidate = patchPath
    if (candidate === null) {
      const profile = process.env.DSH_PROFILE
      if (typeof profile !== 'string' || profile.trim().length === 0) return null
      candidate = path.join(core.config.dshHome, 'profiles', profile.trim(), 'cordis.patch.yml')
    }
    let text
    try {
      const fenced = await core.paths.resolveRead(candidate)
      text = await readFile(fenced.absolute, 'utf8')
    } catch {
      return null
    }
    const lines = text.split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      if (!/^\s*-\s*(id:\s*agent-instructions|name:\s*'?@deepseek-ai\/dsh-agent-instructions'?)\s*$/.test(lines[index])) continue
      const baseIndent = (/^\s*/.exec(lines[index]) ?? [''])[0].length
      for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
        const line = lines[cursor]
        if (line.trim().length === 0) continue
        const indent = (/^\s*/.exec(line) ?? [''])[0].length
        if (indent <= baseIndent && /^\s*-\s/.test(line)) break
        const match = /^\s*maxBytes:\s*(\d+)\s*$/.exec(line)
        if (match !== null) return Number(match[1])
      }
    }
    return null
  }

  /* ---------------------------------------------------------------------- */
  /* Working directory                                                      */
  /* ---------------------------------------------------------------------- */

  /** @param {unknown} value @returns {number} */
  function asTime(value) {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? number : 0
  }

  /**
   * Best available "last touched" timestamp of a session record. Headers carry
   * `updatedAt` on newer hosts and only `createdAt` on older ones; a session
   * object may also expose `updatedAt` at the top level.
   * @param {any} record
   * @param {string} headerKey
   * @returns {number}
   */
  function recency(record, headerKey) {
    const header = record && record[headerKey] ? record[headerKey] : record
    const candidates = [header?.updatedAt, record?.updatedAt, header?.createdAt, record?.createdAt]
    for (const candidate of candidates) {
      const time = asTime(candidate)
      if (time > 0) return time
    }
    return 0
  }

  /**
   * The known cwd the user most recently worked in; live sessions win a tie
   * because a live record is the one this host process actually holds.
   * @param {Array<{ cwd: string, sessionId: string | null, live: boolean, updatedAt: number }>} known
   * @returns {{ cwd: string, sessionId: string | null, live: boolean, updatedAt: number }}
   */
  function mostRecent(known) {
    let best = known[0]
    for (const entry of known) {
      if (entry.updatedAt > best.updatedAt) best = entry
      else if (entry.updatedAt === best.updatedAt && entry.live && !best.live) best = entry
    }
    return best
  }


  /**
   * Resolve the directory whose instruction chain is shown. Only directories
   * the host itself reports are trusted: a request-supplied `cwd` is accepted
   * solely when it equals a live or persisted session working directory.
   * @param {unknown} requested
   * @returns {Promise<{
   *   cwd: string,
   *   source: 'session' | 'working-directory-default' | 'process-cwd',
   *   session?: unknown,
   *   knownCwds: Array<{ cwd: string, sessionId: string | null, live: boolean }>,
   * }>}
   */
  const KNOWN_CWDS_TTL_MS = 30_000
  let knownCwdsCache = null
  let knownCwdsInflight = null
  function knownSessionEntries() {
    if (knownCwdsCache !== null && Date.now() - knownCwdsCache.at < KNOWN_CWDS_TTL_MS) {
      return Promise.resolve(knownCwdsCache.entries)
    }
    if (knownCwdsInflight !== null) return knownCwdsInflight
    const run = collectSessionEntries().then((entries) => {
      knownCwdsCache = { at: Date.now(), entries }
      knownCwdsInflight = null
      return entries
    }, (error) => {
      knownCwdsInflight = null
      throw error
    })
    knownCwdsInflight = run
    return run
  }

  async function collectSessionEntries() {
    const sessions = service('sessions')
    const known = []
    let liveSession
    if (sessions !== undefined && typeof sessions.list === 'function') {
      try {
        for (const session of sessions.list()) {
          const cwd = session?.header?.cwd
          if (typeof cwd === 'string' && path.isAbsolute(cwd)) {
            known.push({
              cwd,
              sessionId: session.id === undefined ? null : String(session.id),
              live: true,
              updatedAt: recency(session, 'header'),
            })
            if (liveSession === undefined) liveSession = session
          }
        }
      } catch {
        // A listing failure only removes the live source; the query service may still answer.
      }
    }
    const query = service('sessionQuery')
    if (query !== undefined && typeof query.listSessions === 'function') {
      try {
        const records = await query.listSessions()
        const ordered = Array.isArray(records)
          ? [...records].sort((left, right) => Number(right?.header?.createdAt ?? 0) - Number(left?.header?.createdAt ?? 0))
          : []
        for (const record of ordered) {
          const cwd = record?.header?.cwd
          if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) continue
          if (known.some((entry) => entry.cwd === cwd)) continue
          known.push({
            cwd,
            sessionId: record?.header?.id === undefined ? null : String(record.header.id),
            live: false,
            updatedAt: recency(record, 'header'),
          })
        }
      } catch {
        // Persisted cwds are an enhancement, never a requirement.
      }
    }
    return { entries: known, liveSession }
  }

  async function resolveCwd(requested, options = {}) {
    const resolvedList = await knownSessionEntries()
    const known = Array.isArray(resolvedList) ? resolvedList : resolvedList.entries
    const liveSession = Array.isArray(resolvedList) ? undefined : resolvedList.liveSession
    const defaultDirectory = (() => {
      const workingDirectory = service('workingDirectory')
      const value = workingDirectory?.defaultDirectory
      return typeof value === 'string' && path.isAbsolute(value) ? value : undefined
    })()

    if (requested !== undefined && requested !== null) {
      if (typeof requested !== 'string' || requested.length === 0) throw badRequest('cwd 必须是绝对路径字符串')
      if (!path.isAbsolute(requested)) throw badRequest('cwd 必须是绝对路径')
      const normalized = path.resolve(requested)
      const match = known.find((entry) => entry.cwd === normalized)
      if (match === undefined && options.trustedInternal !== true) {
        throw forbidden('该目录不是任何会话的工作目录，已拒绝', { hint: '请先让会话在该目录下工作，或使用默认工作目录' })
      }
      return { cwd: normalized, source: 'session', knownCwds: known, session: liveSession }
    }
    if (known.length > 0) {
      // A settings page has no session of its own (the slot hands it only `close`),
      // so the default must be the workspace the user most recently touched. Falling
      // back to the first listed session showed another project's instruction file
      // and could write there.
      const freshest = mostRecent(known)
      const cwd = freshest.cwd
      const session = liveSession !== undefined && liveSession?.header?.cwd === cwd ? liveSession : undefined
      return { cwd, source: 'session', knownCwds: known, session }
    }
    if (defaultDirectory !== undefined) {
      return { cwd: defaultDirectory, source: 'working-directory-default', knownCwds: known }
    }
    return { cwd: process.cwd(), source: 'process-cwd', knownCwds: known }
  }

  /* ---------------------------------------------------------------------- */
  /* Discovery                                                              */
  /* ---------------------------------------------------------------------- */

  /** @param {string} filePath @returns {Promise<boolean>} */
  async function existsAsMarker(filePath) {
    try {
      await nodeStat(filePath)
      return true
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
      throw error
    }
  }

  /**
   * @param {string} cwd
   * @param {readonly string[]} markers
   * @returns {Promise<{ root: string, warnings: string[] }>}
   */
  async function findProjectRoot(cwd, markers) {
    const warnings = []
    let current = path.resolve(cwd)
    for (;;) {
      // Probe markers at one directory level concurrently, preserving the
      // declared marker priority order when selecting the match.
      const probes = await Promise.all(markers.map(async (marker) => {
        try {
          return { marker, found: await existsAsMarker(path.join(current, marker)), error: null }
        } catch (error) {
          return { marker, found: false, error }
        }
      }))
      const firstError = probes.find((probe) => probe.error !== null)
      if (firstError !== undefined) {
        warnings.push(`探测项目根标记 ${path.join(current, firstError.marker)} 失败：${String(firstError.error?.message ?? firstError.error).slice(0, 160)}`)
        return { root: current, warnings }
      }
      if (probes.some((probe) => probe.found)) return { root: current, warnings }
      const parent = path.dirname(current)
      if (parent === current) return { root: path.resolve(cwd), warnings }
      current = parent
    }
  }

  /**
   * Inclusive root-to-cwd directory chain, broadest first.
   * @param {string} root
   * @param {string} cwd
   * @returns {string[]}
   */
  function ancestorChain(root, cwd) {
    const chain = []
    let current = path.resolve(cwd)
    const resolvedRoot = path.resolve(root)
    while (current !== resolvedRoot) {
      chain.push(current)
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
    chain.push(resolvedRoot)
    return chain.reverse()
  }

  /** @param {string} root @param {string} target @returns {boolean} */
  function isInside(root, target) {
    const normalRoot = path.resolve(root)
    const normalTarget = path.resolve(target)
    return normalTarget === normalRoot || normalTarget.startsWith(`${normalRoot}${path.sep}`)
  }

  /**
   * Widen the read/write fence with the directories the host itself reports as
   * this session's instruction scope: the working directory, the project root
   * found by marker walk (never the filesystem root), and the shared agents
   * root. Request input never reaches this function.
   * @param {string} cwd
   * @param {Record<string, any>} config
   * @returns {Promise<{ root: string, warnings: string[] }>}
   */
  async function widenFence(cwd, config) {
    const probe = await findProjectRoot(cwd, config.projectRootMarkers)
    for (const root of [cwd, probe.root, agentsHome()]) {
      if (typeof root !== 'string' || !path.isAbsolute(root)) continue
      if (path.parse(root).root === root) continue
      try {
        core.paths.addRoot('read', root)
        core.paths.addRoot('write', root)
      } catch {
        // An unusable root simply stays outside the fence.
      }
    }
    return probe
  }

  /**
   * Read one instruction file as exact bytes plus the host version token.
   * @param {string} filePath
   * @param {number} maxSourceBytes
   * @returns {Promise<{
   *   available: false,
   *   reason: string,
   *   bytes?: number,
   *   mtimeMs?: number,
   * } | {
   *   available: true,
   *   absolute: string,
   *   resolvedPath: string,
   *   bytes: Buffer,
   *   text: string,
   *   hash: string,
   *   size: number,
   *   mtimeMs: number,
   *   bom: boolean,
   *   tooLarge: boolean,
   *   target?: unknown,
   *   version?: unknown,
   * }>}
   */
  async function loadFile(filePath, maxSourceBytes) {
    // The candidate keeps its own lexical path so a symlinked sibling
    // (CLAUDE.md -> AGENTS.md) stays a distinct candidate and can be reported as
    // a content duplicate, exactly like the host's discovery does. The fence is
    // still checked on the resolved target, so a link escaping the allowed roots
    // is rejected instead of followed.
    const absolute = path.resolve(filePath)
    let resolvedPath
    try {
      resolvedPath = (await core.paths.resolveRead(absolute)).absolute
    } catch (error) {
      return { available: false, reason: `路径不在允许范围内：${String(error?.message ?? error).slice(0, 160)}` }
    }
    // Fast local existence check FIRST: discovery probes 20+ candidate paths per
    // directory chain that mostly do not exist. Asking the remote sandbox fs
    // service to resolve/stat every missing candidate adds seconds of RPC
    // round-trips. Only files that exist locally need a host version token.
    const localInfo = await nodeStat(absolute).catch((error) => {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
      return error
    })
    if (localInfo === null || (localInfo instanceof Error && (localInfo.code === 'EACCES' || localInfo.code === 'EPERM'))) {
      return { available: false, reason: '文件不存在或不可读（本地探测）' }
    }
    if (localInfo instanceof Error) throw localInfo
    if (!localInfo.isFile()) return { available: false, reason: '目标不是普通文件' }

    const fs = fsService()
    let target
    let version
    if (fs !== undefined) {
      try {
        target = await fs.resolve(absolute)
        const info = await fs.stat(target)
        if (info !== undefined && info.type === 'file') version = info.version
      } catch (error) {
        // A provider failure or mismatch only costs the optimistic-lock token;
        // reading the bytes from disk still gives the exact current content.
        target = undefined
        version = undefined
      }
    }
    let buffer
    try {
      buffer = await readFile(absolute)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { available: false, reason: '文件不存在（读取时已被移除）' }
      if (error?.code === 'EACCES' || error?.code === 'EPERM') return { available: false, reason: '没有读取权限' }
      throw error
    }
    const info = localInfo
    if (!info.isFile()) return { available: false, reason: '目标不是普通文件' }
    const decoded = decodeStrict(buffer)
    const tooLarge = buffer.byteLength > maxSourceBytes
    if (!decoded.ok) {
      return { available: false, reason: '文件不是合法的 UTF-8 文本，无法安全编辑', bytes: buffer.byteLength, mtimeMs: info.mtimeMs }
    }
    const bom = hasUtf8Bom(buffer)
    const text = decoded.text
    return {
      available: true,
      absolute,
      resolvedPath,
      bytes: buffer,
      text,
      hash: sha256(buffer),
      size: buffer.byteLength,
      mtimeMs: info.mtimeMs,
      bom,
      tooLarge,
      target,
      version,
    }
  }

  const DISCOVER_CACHE_TTL_MS = 3000
  /** @type {Map<string, { at: number, value: any }>} */
  const discoverCache = new Map()
  /** @type {Map<string, Promise<any>>} */
  const discoverInflight = new Map()

  /**
   * Enumerate the instruction chain for one working directory, in the exact
   * order and grouping the host uses.
   * @param {{ cwd: string, session?: unknown }} input
   * @returns {Promise<{
   *   cwd: string,
   *   projectRoot: string,
   *   config: Record<string, any>,
   *   warnings: string[],
   *   items: Array<Record<string, any>>,
   *   chains: { userGlobal: Record<string, any>, project: Record<string, any> },
   * }>}
   */
  async function discover(input, options = {}) {
    if (options.fresh === true) return computeDiscover(input)
    const key = path.resolve(input.cwd)
    const now = Date.now()
    const hit = discoverCache.get(key)
    if (hit !== undefined && now - hit.at < DISCOVER_CACHE_TTL_MS) return hit.value
    if (discoverInflight.has(key)) return discoverInflight.get(key)
    const promise = computeDiscover(input).then((value) => {
      discoverCache.set(key, { at: Date.now(), value })
      discoverInflight.delete(key)
      return value
    }, (error) => {
      discoverInflight.delete(key)
      throw error
    })
    discoverInflight.set(key, promise)
    return promise
  }

  async function computeDiscover(input) {
    const config = await discoveryConfig()
    const cwd = path.resolve(input.cwd)
    const rootProbe = await widenFence(cwd, config)
    const warnings = [...rootProbe.warnings]
    /** @type {Array<Record<string, any>>} */
    const items = []
    const seen = new Set()
    /** @param {Record<string, any>} item */
    const push = (item) => {
      if (seen.has(item.path)) return
      seen.add(item.path)
      items.push(item)
    }

    const globalRoots = [
      { home: core.config.dshHome, source: 'user-global', display: `~/${path.basename(core.config.dshHome)}` },
      { home: agentsHome(), source: 'agents-home', display: `~/${path.basename(agentsHome())}` },
    ]
    // Read candidate files concurrently: each loadFile does resolve + stat +
    // read through the host fs service, so serial awaits multiplied into
    // multi-second scans on slow sandboxes. Results are folded back in the
    // original deterministic order below.
    const globalLoads = await Promise.all(globalRoots.map(async (root) => ({
      root,
      loaded: await loadFile(path.join(root.home, USER_GLOBAL_FILE), config.maxSourceBytes),
    })))
    for (const { root, loaded } of globalLoads) {
      if (!loaded.available) {
        if (!String(loaded.reason).includes('不存在')) {
          warnings.push(`${root.display}/${USER_GLOBAL_FILE}：${loaded.reason}`)
        }
        continue
      }
      push(makeItem({ loaded, source: root.source, directory: root.home, fileName: USER_GLOBAL_FILE, displayPath: `${root.display}/${USER_GLOBAL_FILE}`, cwd }))
    }

    const projectRoot = rootProbe.root
    const tasks = []
    for (const directory of ancestorChain(projectRoot, cwd)) {
      for (const candidates of [config.instructionFileCandidates, config.localInstructionFileCandidates]) {
        for (const fileName of candidates) {
          tasks.push({ directory, fileName, absolute: path.join(directory, fileName) })
        }
      }
    }
    const projectLoads = await Promise.all(tasks.map(async (task) => ({ ...task, loaded: await loadFile(task.absolute, config.maxSourceBytes) })))
    for (const { directory, fileName, absolute, loaded } of projectLoads) {
      if (!loaded.available) continue
      const relative = path.relative(projectRoot, absolute)
      const isLocal = config.localInstructionFileCandidates.includes(fileName)
      push(makeItem({
        loaded,
        source: isLocal ? 'project-local' : 'project',
        directory,
        fileName,
        displayPath: relative.length === 0 ? fileName : relative.split(path.sep).join('/'),
        cwd,
      }))
    }

    // Content dedup per candidate group: both user-global roots form one group,
    // every project directory forms its own (files.ts:430-446).
    const firstDigest = new Map()
    for (const item of items) {
      // The host drops a source file above maxSourceBytes entirely (files.ts:397),
      // so it participates in neither deduplication nor the budget.
      if (!item.readable || item.tooLarge) continue
      const group = item.source === 'agents-home' ? 'user-global' : item.source === 'user-global' ? 'user-global' : item.directory
      if (!firstDigest.has(group)) firstDigest.set(group, new Map())
      const groupMap = firstDigest.get(group)
      const digest = sha1(String(item.text ?? '').trim())
      const owner = groupMap.get(digest)
      if (owner === undefined) {
        groupMap.set(digest, item.path)
        item.deduped = false
      } else {
        item.deduped = true
        item.dedupedBy = owner
      }
    }

    const globalChainFiles = items.filter((item) => item.readable && !item.tooLarge && !item.deduped && (item.source === 'user-global' || item.source === 'agents-home'))
    const projectChainFiles = items.filter((item) => item.readable && !item.tooLarge && !item.deduped && (item.source === 'project' || item.source === 'project-local'))
    /** @param {Record<string, any>} item */
    const renderFile = (item) => ({ displayPath: item.displayPath, content: String(item.text ?? '') })
    const globalBudget = budgetChain(globalChainFiles.map(renderFile), config.maxBytes)
    const projectBudget = budgetChain(projectChainFiles.map(renderFile), config.maxBytes)

    for (const item of items) {
      const chain = item.source === 'user-global' || item.source === 'agents-home' ? globalBudget : projectBudget
      item.budgetOmitted = chain.omitted.includes(item.displayPath)
      item.budgetTruncated = chain.truncated.some((entry) => entry.displayPath === item.displayPath)
      item.inEffectiveChain = item.readable && !item.tooLarge && !item.deduped && !item.budgetOmitted
    }

    return {
      cwd,
      projectRoot,
      config,
      warnings,
      items,
      chains: {
        userGlobal: { ...globalBudget, files: globalChainFiles.length },
        project: { ...projectBudget, files: projectChainFiles.length },
      },
    }
  }

  /**
   * Build one discovery row with its metadata and scope verdict.
   * @param {{
   *   loaded: Record<string, any>,
   *   source: string,
   *   directory: string,
   *   fileName: string,
   *   displayPath: string,
   *   cwd: string,
   * }} input
   * @returns {Record<string, any>}
   */
  function makeItem(input) {
    const { loaded } = input
    if (!loaded.available) {
      return {
        path: path.join(input.directory, input.fileName),
        displayPath: input.displayPath,
        source: input.source,
        sourceLabel: input.source,
        directory: input.directory,
        fileName: input.fileName,
        available: false,
        readable: false,
        editable: false,
        reason: loaded.reason,
        bytes: loaded.bytes ?? null,
        mtimeMs: loaded.mtimeMs ?? null,
        hash: null,
        withinScope: true,
        inScope: true,
        inEffectiveChain: false,
        deduped: false,
        dedupedBy: null,
        budgetOmitted: false,
        budgetTruncated: false,
        tooLarge: false,
      }
    }
    const withinScope = input.source === 'user-global' || input.source === 'agents-home'
      ? true
      : isInside(loaded.absolute, input.cwd) || isInside(input.directory, input.cwd)
    return {
      path: loaded.absolute,
      displayPath: input.displayPath,
      source: input.source,
      sourceLabel: input.source,
      directory: input.directory,
      fileName: input.fileName,
      available: true,
      readable: true,
      editable: loaded.resolvedPath === undefined ? true : path.basename(loaded.resolvedPath) === input.fileName,
      reason: null,
      bytes: loaded.size,
      rawBytes: loaded.bytes,
      mtime: loaded.mtimeMs,
      mtimeMs: loaded.mtimeMs,
      hash: loaded.hash,
      bom: loaded.bom,
      withinScope,
      inScope: withinScope,
      inEffectiveChain: false,
      deduped: false,
      dedupedBy: null,
      budgetOmitted: false,
      budgetTruncated: false,
      tooLarge: loaded.tooLarge,
      // Kept in memory for dedup/validation and stripped before the response.
      text: loaded.text,
      target: loaded.target,
      version: loaded.version,
    }
  }

  /** @param {Record<string, any>} item @returns {Record<string, any>} */
  function publicItem(item) {
    const { text, rawBytes, target, version, readable, ...rest } = item
    void text
    void rawBytes
    void target
    void version
    void readable
    return { ...rest, truncated: rest.tooLarge === true }
  }

  /* ---------------------------------------------------------------------- */
  /* Path authorization                                                     */
  /* ---------------------------------------------------------------------- */

  /**
   * Real path when it exists, otherwise the lexical path. Directory-chain
   * checks must compare one spelling on both sides: a session cwd reached
   * through a symlink resolves to the real directory.
   * @param {string} target
   * @returns {Promise<string>}
   */
  async function realPathOr(target) {
    try {
      return await realpath(target)
    } catch {
      return path.resolve(target)
    }
  }

  /**
   * Structurally authorize one instruction file path: it must live in a
   * user-global root or on the ancestor chain of the working directory, and its
   * name must be one of the configured candidates. This is what keeps writes
   * inside the discovered instruction surface even when the client's list is
   * stale.
   * @param {string} cwd
   * @param {string} requested
   * @param {Record<string, any>} config
   * @returns {Promise<{ absolute: string, source: string, directory: string, fileName: string }>}
   */
  async function authorizePath(cwd, requested, config) {
    if (typeof requested !== 'string' || requested.trim().length === 0) throw badRequest('path 不能为空')
    if (!path.isAbsolute(requested)) throw badRequest('path 必须是绝对路径')
    const absoluteInput = path.resolve(requested)
    const fileName = path.basename(absoluteInput)
    const candidates = new Set([USER_GLOBAL_FILE, ...config.instructionFileCandidates, ...config.localInstructionFileCandidates])
    if (!candidates.has(fileName)) {
      throw forbidden('只允许编辑指令文件（AGENTS.md / CLAUDE.md / *.local.md 等候选名）', { hint: `文件名 ${fileName} 不在候选清单内` })
    }
    const rootProbe = await widenFence(cwd, config)
    let resolvedPath
    try {
      resolvedPath = (await core.paths.resolveRead(absoluteInput)).absolute
    } catch (error) {
      throw forbidden('路径不在允许范围内', { hint: String(error?.message ?? error).slice(0, 200) })
    }
    const directory = path.dirname(absoluteInput)
    // A symlink named like an instruction file must not redirect the read or
    // the write somewhere else: the resolved target has to keep the same file
    // name and stay inside the same authorized directory.
    const resolvedDirectory = path.dirname(resolvedPath)
    if (path.basename(resolvedPath) !== fileName) {
      throw forbidden('指令文件是符号链接，且指向另一个文件名', { hint: '只允许读取/编辑真实的指令文件，请改用实际文件路径' })
    }
    const globalHomes = [core.config.dshHome, agentsHome()]
    const directoryReal = await realPathOr(directory)
    for (const home of globalHomes) {
      const homeReal = await realPathOr(home)
      if ((path.resolve(directory) === path.resolve(home) || directoryReal === homeReal) && fileName === USER_GLOBAL_FILE) {
        if (path.resolve(resolvedDirectory) !== homeReal) {
          throw forbidden('全局指令文件是符号链接，指向其它目录', { hint: '只允许真实文件' })
        }
        return {
          absolute: resolvedPath,
          resolvedPath,
          source: path.resolve(home) === path.resolve(core.config.dshHome) ? 'user-global' : 'agents-home',
          directory: resolvedDirectory,
          fileName,
        }
      }
    }
    // Widen first: a file at the project root is an ancestor of cwd, not inside it.
    const chain = ancestorChain(await realPathOr(rootProbe.root), await realPathOr(cwd))
    if (!chain.some((entry) => path.resolve(entry) === path.resolve(resolvedDirectory))) {
      throw forbidden('该文件不在当前工作目录的指令链上', { hint: '只允许编辑本项目根到会话工作目录之间的指令文件' })
    }
    const isLocal = config.localInstructionFileCandidates.includes(fileName)
    return { absolute: resolvedPath, resolvedPath, source: isLocal ? 'project-local' : 'project', directory: resolvedDirectory, fileName }
  }

  /* ---------------------------------------------------------------------- */
  /* Writing                                                                */
  /* ---------------------------------------------------------------------- */

  /**
   * Keep the original line-ending style and byte-order mark unless the edit
   * itself changed them, and restore a trailing newline that only looks lost
   * because nothing else changed.
   * @param {{ originalText: string, originalBom: boolean, incoming: string }} input
   * @returns {{ text: string, applied: Record<string, string> }}
   */
  function preserveFormatting(input) {
    const original = analyzeNewlines(input.originalText)
    let text = input.incoming.replace(/^\uFEFF/, '')
    const incoming = analyzeNewlines(text)
    const applied = { eol: 'kept', trailingNewline: 'kept', bom: input.originalBom ? 'kept' : 'none' }
    if (original.eol === 'crlf' && (incoming.lf > 0 || incoming.loneCr > 0)) {
      text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n')
      applied.eol = 'converted-to-crlf'
    } else if (original.eol === 'lf' && (incoming.crlf > 0 || incoming.loneCr > 0)) {
      text = text.replace(/\r\n|\r/g, '\n')
      applied.eol = 'converted-to-lf'
    }
    const originalEnded = /(?:\r\n|\n|\r)$/.test(input.originalText)
    const incomingEnded = /(?:\r\n|\n|\r)$/.test(text)
    if (originalEnded && !incomingEnded) {
      const trimmedOriginal = input.originalText.replace(/(?:\r\n|\n|\r)+$/, '')
      const trimmedIncoming = text.replace(/(?:\r\n|\n|\r)+$/, '')
      if (trimmedOriginal === trimmedIncoming) {
        text += original.eol === 'crlf' ? '\r\n' : '\n'
        applied.trailingNewline = 'restored'
      } else {
        applied.trailingNewline = 'removed-by-user'
      }
    } else if (!originalEnded && incomingEnded) {
      applied.trailingNewline = 'added-by-user'
    }
    if (input.originalBom) text = `\uFEFF${text}`
    return { text, applied }
  }

  /**
   * Write through the host filesystem provider when it exists, with the host
   * version as the authoritative stale guard, and fall back to the plugin's
   * atomic write only when the provider is absent.
   * @param {{
   *   absolute: string,
   *   resolvedPath: string,
   *   text: string,
   *   version: unknown,
   *   policy: Record<string, unknown> | undefined,
   * }} input
   * @returns {Promise<void>}
   */
  async function writeThrough(input) {
    const fs = fsService()
    if (fs !== undefined && input.version !== undefined) {
      const target = await fs.resolve(input.absolute)
      await fs.writeText(target, input.text, { kind: 'replaceIfVersion', version: input.version }, undefined, input.policy)
      return
    }
    if (fs !== undefined) {
      const target = await fs.resolve(input.absolute)
      // No version token available: still route through the provider so its
      // sandbox check applies, with the hash check done by the caller.
      await fs.writeText(target, input.text, undefined, undefined, input.policy)
      return
    }
    // Writing to the resolved target keeps a symlinked candidate a symlink: a
    // rename onto the link path would replace the link with a regular file.
    const destination = input.resolvedPath === undefined || input.resolvedPath === '' ? input.absolute : input.resolvedPath
    await core.paths.assertInsideWriteRoots(destination)
    await writeFileAtomic(destination, input.text)
  }

  /**
   * Map one host filesystem failure to the plugin's HTTP error.
   * @param {unknown} error
   * @param {string} displayPath
   * @returns {ApiError}
   */
  function mapWriteError(error, displayPath) {
    const code = String(error?.code ?? '')
    if (code === 'FS_STALE_VERSION') return conflict('文件已被外部修改（写入时版本不一致）', { hint: displayPath })
    if (code === 'FS_SANDBOX_DENIED' || code === 'FS_PERMISSION_DENIED') {
      return forbidden('宿主沙箱拒绝写入该文件', { hint: `${displayPath}：${String(error?.message ?? error).slice(0, 160)}` })
    }
    if (code === 'FS_NOT_FOUND') return notFound('文件已不存在', { hint: displayPath })
    if (code === 'FS_NOT_TEXT' || code === 'FS_NOT_REGULAR_FILE') {
      return unsupported('目标不是可写的普通 UTF-8 文件', { hint: displayPath })
    }
    return new ApiError('internal', '写入失败', { hint: `${displayPath}：${String(error?.message ?? error).slice(0, 200)}`, cause: error })
  }

  /**
   * The single save pipeline shared by `agents.save` and `agents.restore`:
   * lock → read → hash guard → backup → versioned write → read-back verify →
   * rollback on mismatch → audit.
   * @param {{
   *   cwd: string,
   *   config: Record<string, any>,
   *   absolute: string,
   *   displayPath: string,
   *   content: string,
   *   expectedHash: string,
   *   force: boolean,
   *   note: string,
   *   policy: Record<string, unknown> | undefined,
   *   op: string,
   * }} input
   * @returns {Promise<Record<string, any>>}
   */
  async function savePipeline(input) {
    const maxSourceBytes = Number(input.config.maxSourceBytes) || DEFAULT_MAX_SOURCE_BYTES
    if (byteLength(input.content) > maxSourceBytes) {
      throw new ApiError('too_large', `内容超过单文件上限 ${maxSourceBytes} 字节`)
    }
    return storage.withLock(`agents:${backupKey(input.absolute)}`, async () => {
      const before = await loadFile(input.absolute, maxSourceBytes)
      if (!before.available) throw notFound('文件不可写或不存在', { hint: String(before.reason ?? '') })
      if (before.hash !== input.expectedHash && !input.force) {
        const diff = unifiedDiff(before.text, input.content, { context: 1, maxLines: 400, fromLabel: '磁盘当前内容', toLabel: '编辑器内容' })
        throw conflict('文件已被外部修改', {
          hint: `expected=${input.expectedHash.slice(0, 12)} actual=${before.hash.slice(0, 12)}; diff +${diff.added}/-${diff.removed}；磁盘未被覆盖`,
        })
      }

      const preserved = preserveFormatting({ originalText: before.text, originalBom: before.bom, incoming: input.content })
      const nextBytes = Buffer.from(preserved.text, 'utf8')
      const nextHash = sha256(nextBytes)

      // The previous content must be safely on disk before the target changes.
      let backup
      try {
        backup = await storage.addBackup({
          filePath: input.absolute,
          content: before.bom ? `\uFEFF${before.text}` : before.text,
          hash: before.hash,
          note: input.note,
        })
      } catch (error) {
        await storage.audit({ op: input.op, target: input.absolute, result: 'backup_failed' }).catch(() => {})
        throw notReady('无法创建备份，已拒绝写入', { hint: String(error?.message ?? error).slice(0, 200) })
      }

      try {
        await writeThrough({
          absolute: input.absolute,
          resolvedPath: before.resolvedPath,
          text: preserved.text,
          version: before.version,
          policy: input.policy,
        })
      } catch (error) {
        await storage.audit({ op: input.op, target: input.absolute, result: 'write_failed', detail: String(error?.code ?? '') }).catch(() => {})
        const mapped = mapWriteError(error, input.displayPath)
        if (mapped.code === 'conflict') {
          const latest = await loadFile(input.absolute, maxSourceBytes).catch(() => undefined)
          const actual = latest !== undefined && latest.available ? latest.hash : 'unknown'
          mapped.hint = `expected=${input.expectedHash.slice(0, 12)} actual=${String(actual).slice(0, 12)}; 备份=${backup.name}`
        }
        throw mapped
      }

      const readBack = await loadFile(input.absolute, maxSourceBytes)
      if (!readBack.available || readBack.hash !== nextHash) {
        // Restore from the backup we just wrote, guarded by the freshly observed version.
        let rolledBack = false
        try {
          const current = await loadFile(input.absolute, maxSourceBytes)
          if (current.available) {
            await writeThrough({
              absolute: input.absolute,
              resolvedPath: current.resolvedPath,
              text: before.bom ? `\uFEFF${before.text}` : before.text,
              version: current.version,
              policy: input.policy,
            })
            const verified = await loadFile(input.absolute, maxSourceBytes)
            rolledBack = verified.available && verified.hash === before.hash
          }
        } catch {
          rolledBack = false
        }
        await storage.audit({ op: input.op, target: input.absolute, result: rolledBack ? 'rollback' : 'rollback_failed' }).catch(() => {})
        throw new ApiError('internal', rolledBack ? '写入后回读校验不一致，已用备份回滚' : '写入后回读校验不一致，且回滚失败', {
          hint: `备份文件名：${backup.name}（原始 hash ${before.hash.slice(0, 12)}）`,
        })
      }

      await storage.audit({
        op: input.op,
        target: input.absolute,
        result: 'ok',
        detail: `${backup.name} ${before.hash.slice(0, 12)}->${nextHash.slice(0, 12)}`,
      }).catch(() => {})

      return {
        available: true,
        path: input.absolute,
        displayPath: input.displayPath,
        hash: nextHash,
        previousHash: before.hash,
        bytes: nextBytes.byteLength,
        writtenAt: new Date().toISOString(),
        backup: { name: backup.name, createdAt: backup.createdAt },
        bom: preserved.text.startsWith('\uFEFF') || preserved.applied.bom === 'kept',
        eol: analyzeNewlines(preserved.text).eol,
        trailingNewline: /(?:\r\n|\n|\r)$/.test(preserved.text),
        applied: preserved.applied,
        guard: before.version === undefined ? 'hash-only' : 'host-version',
        forced: before.hash !== input.expectedHash,
      }
    })
  }

  /* ---------------------------------------------------------------------- */
  /* Validation                                                             */
  /* ---------------------------------------------------------------------- */

  /** @returns {Promise<Record<string, Record<string, unknown>>>} */
  async function ignoredMap() {
    try {
      const state = await storage.readState()
      const agents = state?.agents
      const map = agents?.ignoredIssues
      if (map === null || typeof map !== 'object') return {}
      const out = {}
      for (const [fileKey, records] of Object.entries(map)) {
        if (records === null || typeof records !== 'object') continue
        out[fileKey] = /** @type {Record<string, unknown>} */ (records)
      }
      return out
    } catch {
      return {}
    }
  }

  /**
   * Stat a referenced local path without ever following a path outside the
   * referencing file's own directory tree.
   * @param {string} fileDirectory
   * @param {string} token
   * @returns {Promise<{ checked: boolean, exists: boolean, resolvedPath: string }>}
   */
  async function probeReferencedPath(fileDirectory, token) {
    if (token.startsWith('/') || token.includes('..')) return { checked: false, exists: true, resolvedPath: '' }
    const resolvedPath = path.resolve(fileDirectory, token)
    if (!isInside(fileDirectory, resolvedPath)) return { checked: false, exists: true, resolvedPath }
    try {
      await core.paths.resolveRead(resolvedPath)
    } catch {
      // Outside the fence: not safely observable, so make no claim.
      return { checked: false, exists: true, resolvedPath }
    }
    try {
      await nodeStat(resolvedPath)
      return { checked: true, exists: true, resolvedPath }
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { checked: true, exists: false, resolvedPath }
      return { checked: false, exists: true, resolvedPath }
    }
  }

  /**
   * Run every check for one file and append the derived issues.
   * @param {Record<string, any>} item
   * @param {Record<string, unknown>} ignored
   * @returns {Promise<Array<Record<string, unknown>>>}
   */
  async function checkItem(item, ignored, cwd) {
    if (item.available !== true) return []
    const text = String(item.text ?? '')
    const analysis = analyzeNewlines(text)
    const bytes = item.rawBytes instanceof Uint8Array ? item.rawBytes : Buffer.from(text, 'utf8')
    const issues = runDeterministicChecks({ filePath: item.path, text, bytes, analysis })
    const { lines } = splitLines(text)
    const { inside } = scanFences(lines)
    issues.push(...findSuspectedConflicts(lines, inside))
    // A user-global file describes every project, so its relative references are
    // also legitimate against the current working directory; only a path that is
    // absent from every base is reported.
    const bases = item.source === 'user-global' || item.source === 'agents-home'
      ? [path.dirname(item.path), cwd].filter((base) => typeof base === 'string' && base.length > 0)
      : [path.dirname(item.path)]
    const requireExplicitPrefix = item.source === 'user-global' || item.source === 'agents-home'
    for (const reference of findPathReferences(lines, inside)) {
      // A user-global memory file routinely names paths that belong to other
      // projects, so only an explicitly file-relative reference ("original ./x")
      // is treated as a claim about this file's directory.
      if (requireExplicitPrefix && !reference.token.startsWith('./')) continue
      for (const base of bases) {
        const probe = await probeReferencedPath(base, reference.token)
        if (!probe.checked || probe.exists) break
        if (base !== bases[bases.length - 1]) continue
        issues.push(missingPathIssue({ line: reference.line, token: reference.token, resolvedPath: probe.resolvedPath }))
      }
    }
    return fingerprintIssues(issues, item.path, ignored[backupKey(item.path)] ?? {})
  }

  /** @param {Array<Record<string, unknown>>} issues @returns {{ error: number, warn: number, info: number, ignored: number }} */
  function countIssues(issues) {
    const counts = { error: 0, warn: 0, info: 0, ignored: 0 }
    for (const issue of issues) {
      if (issue.ignored === true) {
        counts.ignored += 1
        continue
      }
      const severity = String(issue.severity ?? 'info')
      if (severity === 'error') counts.error += 1
      else if (severity === 'warn') counts.warn += 1
      else counts.info += 1
    }
    return counts
  }

  /**
   * The over-budget verdict for one chain, or null when the budget is unknown
   * or the chain fits.
   * @param {{ budget: Record<string, any>, label: string, file: Record<string, any> }} input
   * @returns {Record<string, unknown> | null}
   */
  function budgetIssue(input) {
    const budget = input.budget
    if (budget.maxBytes === null) return null
    const rawOver = budget.bytes > budget.maxBytes
    const rendered = budget.omitted.length > 0 || budget.truncated.length > 0
    if (!rawOver && !rendered) return null
    const issue = overBudgetIssue({
      line: 1,
      chainBytes: budget.bytes,
      maxBytes: budget.maxBytes,
      overBy: Math.max(0, budget.bytes - budget.maxBytes),
      chainLabel: `${input.label}链`,
    })
    if (!rawOver && rendered) {
      issue.reason = `${input.label}链渲染字节 ${budget.renderedBytes} 超过宿主预算 ${budget.maxBytes}：宿主会省略 ${budget.omitted.length} 个较宽文件${budget.truncated.length > 0 ? `、并截断 ${budget.truncated.map((entry) => entry.displayPath).join(', ')}` : ''}`
    }
    issue.detail = {
      ...issue.detail,
      renderedBytes: budget.renderedBytes,
      omitted: budget.omitted,
      truncated: budget.truncated,
      chainBytes: budget.bytes,
    }
    return issue
  }

  /**
   * Full validation result for a directory chain or one file.
   * @param {{ cwd: string, session?: unknown, requestedPath?: string }} input
   * @returns {Promise<Record<string, any>>}
   */
  async function validateChain(input) {
    const chainData = await discover({ cwd: input.cwd, session: input.session }, { fresh: true })
    const ignored = await ignoredMap()
    let targets = chainData.items.filter((item) => item.available === true)
    if (input.requestedPath !== undefined) {
      const authorized = await authorizePath(chainData.cwd, input.requestedPath, chainData.config)
      const found = chainData.items.find((item) => item.path === authorized.absolute)
      if (found === undefined) {
        // A structurally valid file that the chain did not list (created after the
        // last discovery) is still worth validating.
        const loaded = await loadFile(authorized.absolute, chainData.config.maxSourceBytes)
        if (!loaded.available) throw notFound('文件不可读', { hint: String(loaded.reason ?? '') })
        targets = [{
          path: loaded.absolute,
          displayPath: path.basename(loaded.absolute),
          available: true,
          bytes: loaded.size,
          rawBytes: loaded.bytes,
          text: loaded.text,
          hash: loaded.hash,
          bom: loaded.bom,
          source: authorized.source,
        }]
      } else {
        targets = [found]
      }
    }
    /** @type {Array<Record<string, unknown>>} */
    const issues = []
    for (const item of targets) {
      issues.push(...await checkItem(item, ignored, chainData.cwd))
    }
    const budgetIssues = []
    // The budget is chain-scoped, so its issue row only appears for a chain-wide
    // validation; a single-file request still reports the verdict in `budget`.
    if (targets.length > 0 && input.requestedPath === undefined) {
      const chainBudgets = [
        { budget: chainData.chains.userGlobal, label: '用户全局', anchor: targets[0] },
        { budget: chainData.chains.project, label: '项目', anchor: targets.at(-1) },
      ]
      for (const entry of chainBudgets) {
        const issue = budgetIssue({ budget: entry.budget, label: entry.label, file: entry.anchor })
        if (issue === null) continue
        issue.file = entry.anchor.path
        issue.path = entry.anchor.path
        const fingerprinted = fingerprintIssues([issue], entry.anchor.path, ignored[backupKey(entry.anchor.path)] ?? {})
        budgetIssues.push(...fingerprinted)
      }
    }
    const all = [...budgetIssues, ...issues]
    const counts = countIssues(all)
    const budget = {
      maxBytes: chainData.config.maxBytes,
      source: chainData.config.maxBytesSource,
      overBudget: budgetIssues.length > 0,
      chainBytes: {
        userGlobal: chainData.chains.userGlobal.bytes,
        project: chainData.chains.project.bytes,
      },
      renderedBytes: {
        userGlobal: chainData.chains.userGlobal.renderedBytes,
        project: chainData.chains.project.renderedBytes,
      },
    }
    const deterministic = all.filter((issue) => issue.category !== 'analysis')
    const analysis = all.filter((issue) => issue.category === 'analysis')
    return {
      available: true,
      cwd: chainData.cwd,
      projectRoot: chainData.projectRoot,
      budget,
      counts,
      deterministicCounts: countIssues(deterministic),
      analysisCounts: countIssues(analysis),
      items: all,
      deterministic,
      analysis,
      ignored: all.filter((issue) => issue.ignored === true).map((issue) => issue.fingerprint),
      warnings: chainData.warnings,
      truncated: false,
      total: all.length,
      note: chainData.config.maxBytes === null
        ? '无法从宿主读取真实 maxBytes，超预算检查已跳过（预算显示为「未知」）'
        : null,
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Method implementations                                                 */
  /* ---------------------------------------------------------------------- */

  /**
   * @param {unknown} params
   * @returns {Promise<Record<string, any>>}
   */
  /**
   * Reassemble the model-facing instruction text from the files on the chain's
   * effective set, using the host's own frame, intro and budget decisions
   * (`dsh-agent-instructions/src/render.ts:255-330`). Read-only: nothing is
   * written, and `exact` states whether every chain stayed inside its budget
   * (the host then emits the same bytes from the same files).
   * @param {{ cwd?: string }} input
   * @returns {Promise<Record<string, any>>}
   */
  async function renderMethod(input) {
    const resolved = await resolveCwd(input?.cwd)
    const chainData = await discover({ cwd: resolved.cwd, session: resolved.session })
    const maxBytes = chainData.config.maxBytes
    if (maxBytes === null || !(maxBytes > 0) || !Number.isFinite(maxBytes)) {
      return {
        available: false,
        reason: '未读到宿主的指令预算（maxBytes），无法判断哪些文件会进入模型',
        hint: '检查宿主 configEditor 的 agent-instructions 配置；只读项',
        cwd: chainData.cwd,
        projectRoot: chainData.projectRoot,
        budget: { maxBytes: null, source: chainData.config.maxBytesSource },
      }
    }
    /** @param {string} kind @returns {Array<{ displayPath: string, content: string }>} */
    const chainFiles = (kind) => chainData.items
      .filter((item) => item.readable && !item.tooLarge && !item.deduped
        && (kind === 'global'
          ? item.source === 'user-global' || item.source === 'agents-home'
          : item.source === 'project' || item.source === 'project-local'))
      .map((item) => ({ displayPath: item.displayPath, content: String(item.text ?? '') }))
    /**
     * Drop what the chain's budget omits and shorten what it truncates.
     * @param {Array<{ displayPath: string, content: string }>} files
     * @param {Record<string, any>} budget
     */
    function applyBudget(files, budget) {
      const omitted = new Set(budget.omitted ?? [])
      const truncatedEntries = new Map((budget.truncated ?? []).map((entry) => [entry.displayPath, entry]))
      /** @type {Array<{ displayPath: string, content: string }>} */
      const kept = []
      for (const file of files) {
        if (omitted.has(file.displayPath)) continue
        const cut = truncatedEntries.get(file.displayPath)
        kept.push(cut === undefined ? file : { displayPath: file.displayPath, content: truncateUtf8(file.content, cut.includedBytes) })
      }
      return kept
    }
    const included = [
      ...applyBudget(chainFiles('global'), chainData.chains.userGlobal),
      ...applyBudget(chainFiles('project'), chainData.chains.project),
    ]
    const omitted = [...(chainData.chains.userGlobal.omitted ?? []), ...(chainData.chains.project.omitted ?? [])]
    const truncated = [...(chainData.chains.userGlobal.truncated ?? []), ...(chainData.chains.project.truncated ?? [])]
    const exact = omitted.length === 0 && truncated.length === 0
    const intro = exact ? AGENT_INSTRUCTIONS_INTRO : COMPACT_AGENT_INSTRUCTIONS_INTRO
    const text = buildInstructionText(included, maxBytes, omitted, truncated, intro)
    return {
      available: true,
      mode: 'files',
      exact,
      cwd: chainData.cwd,
      projectRoot: chainData.projectRoot,
      text,
      bytes: byteLength(text),
      intro,
      budget: {
        maxBytes,
        source: chainData.config.maxBytesSource,
        userGlobal: {
          bytes: chainData.chains.userGlobal.bytes,
          renderedBytes: chainData.chains.userGlobal.renderedBytes,
          fits: chainData.chains.userGlobal.fits,
        },
        project: {
          bytes: chainData.chains.project.bytes,
          renderedBytes: chainData.chains.project.renderedBytes,
          fits: chainData.chains.project.fits,
        },
      },
      sections: included.map((file) => ({ displayPath: file.displayPath, bytes: byteLength(file.content) })),
      omitted,
      truncated,
      warnings: chainData.warnings ?? [],
      note: exact
        ? '两条链都在预算内：文本由这些文件按宿主格式重新组合，宿主注入的字节应与此相同；会话精确视图可逐一比对。'
        : '存在省略或截断：这是按预算规则重组的近似文本，宿主实际注入可能有所不同；请以会话精确视图为准。',
    }
  }

  async function filesMethod(params, context) {
    const p = util.paramsObject(params)
    const requested = optionalStr(p, 'cwd', 4096)
    const limit = util.numParam(p, 'limit', { min: 1, max: 1000, fallback: 200 })
    const resolved = await resolveCwd(requested, { trustedInternal: context?.internal === true })
    const chainData = await discover({ cwd: resolved.cwd, session: resolved.session }, { fresh: params?.refresh === true })
    const items = chainData.items.map(publicItem)
    const capped = util.capList(items, limit)
    return {
      available: true,
      cwd: chainData.cwd,
      projectRoot: chainData.projectRoot,
      cwdSource: resolved.source,
      knownCwds: resolved.knownCwds,
      discovery: {
        projectRootMarkers: chainData.config.projectRootMarkers,
        instructionFileCandidates: chainData.config.instructionFileCandidates,
        localInstructionFileCandidates: chainData.config.localInstructionFileCandidates,
        maxSourceBytes: chainData.config.maxSourceBytes,
        candidatesSource: chainData.config.candidatesSource,
        dedupeRule: '同一候选组内 trim 后内容相同（SHA-1）的文件只保留最先发现的一个',
      },
      budget: {
        maxBytes: chainData.config.maxBytes,
        source: chainData.config.maxBytesSource,
      },
      chains: {
        userGlobal: publicBudget(chainData.chains.userGlobal),
        project: publicBudget(chainData.chains.project),
      },
      items: capped.items,
      total: capped.total,
      truncated: capped.truncated || items.some((item) => item.truncated === true),
      warnings: chainData.warnings,
    }
  }

  /** @param {Record<string, any>} budget @returns {Record<string, any>} */
  function publicBudget(budget) {
    return {
      bytes: budget.bytes,
      renderedBytes: budget.renderedBytes,
      maxBytes: budget.maxBytes,
      files: budget.files ?? null,
      omitted: budget.omitted ?? [],
      truncated: budget.truncated ?? [],
      fits: budget.fits,
    }
  }

  /** @param {unknown} params @returns {Promise<Record<string, any>>} */
  async function readMethod(params) {
    const p = util.paramsObject(params)
    const requested = util.strParam(p, 'path', { max: 4096 })
    const config = await discoveryConfig()
    const resolved = await resolveCwd(optionalStr(p, 'cwd', 4096))
    const authorized = await authorizePath(resolved.cwd, requested, config)
    const loaded = await loadFile(authorized.absolute, config.maxSourceBytes)
    if (!loaded.available) {
      if (String(loaded.reason).includes('不存在')) throw notFound('指令文件不存在', { hint: authorized.absolute })
      throw unsupported(String(loaded.reason), { hint: authorized.absolute })
    }
    if (loaded.tooLarge) {
      throw new ApiError('too_large', `文件 ${loaded.size} 字节，超过单文件上限 ${config.maxSourceBytes}，宿主不会把它加入指令链`, {
        hint: '请先拆分或精简该文件；本编辑器不提供超限文件的编辑',
      })
    }
    const analysis = analyzeNewlines(loaded.text)
    const size = textSize(loaded.text)
    return {
      available: true,
      path: loaded.absolute,
      displayPath: authorizationDisplay(resolved.cwd, authorized),
      source: authorized.source,
      text: loaded.text,
      hash: loaded.hash,
      bytes: loaded.size,
      mtimeMs: loaded.mtimeMs,
      lineCount: size.lineCount,
      charCount: size.charCount,
      encoding: loaded.bom ? 'utf8-bom' : 'utf8',
      bom: loaded.bom,
      eol: analysis.eol,
      newlineCounts: { lf: analysis.lf, crlf: analysis.crlf, loneCr: analysis.loneCr },
      endsWithNewline: analysis.endsWithNewline,
      tooLarge: loaded.tooLarge,
      maxSourceBytes: config.maxSourceBytes,
      absoluteWordCount: countAbsoluteWording(loaded.text),
      guard: loaded.version === undefined ? 'hash-only' : 'host-version',
      budget: { maxBytes: config.maxBytes, source: config.maxBytesSource },
    }
  }

  /**
   * @param {string} cwd
   * @param {{ absolute: string, source: string, directory: string, fileName: string }} authorized
   * @returns {string}
   */
  function authorizationDisplay(cwd, authorized) {
    if (authorized.source === 'user-global' || authorized.source === 'agents-home') {
      return `~/${path.basename(authorized.directory)}/${authorized.fileName}`
    }
    const relative = path.relative(cwd, authorized.absolute)
    return relative.startsWith('..') || path.isAbsolute(relative) ? authorized.absolute : relative.split(path.sep).join('/')
  }

  /** @param {unknown} params @returns {Promise<Record<string, any>>} */
  async function saveMethod(params, context) {
    discoverCache.clear()
    const p = util.paramsObject(params)
    if (context?.perm?.authenticated !== true) throw forbidden('写入需要已认证的本地请求')
    const requested = util.strParam(p, 'path', { max: 4096 })
    const content = util.strParam(p, 'content', { max: MAX_EDIT_CHARS })
    const expectedHash = util.strParam(p, 'expectedHash', { max: 128 })
    if (!/^[0-9a-f]{64}$/.test(expectedHash)) throw badRequest('expectedHash 必须是 sha256 十六进制摘要')
    const note = util.strParam(p, 'note', { max: 200, required: false, fallback: '' })
    const force = util.boolParam(p, 'force', false)
    const config = await discoveryConfig()
    const resolved = await resolveCwd(optionalStr(p, 'cwd', 4096))
    const authorized = await authorizePath(resolved.cwd, requested, config)
    const policy = sandboxPolicy(resolved.session)
    const result = await savePipeline({
      cwd: resolved.cwd,
      config,
      absolute: authorized.absolute,
      displayPath: authorizationDisplay(resolved.cwd, authorized),
      content,
      expectedHash,
      force,
      note,
      policy,
      op: 'agents.save',
    })
    return { ...result, absolute: result.path, path: result.path }
  }

  /** @param {unknown} params @returns {Promise<Record<string, any>>} */
  async function backupsMethod(params) {
    const p = util.paramsObject(params)
    const requested = util.strParam(p, 'path', { max: 4096 })
    const limit = util.numParam(p, 'limit', { min: 1, max: 200, fallback: 50 })
    const config = await discoveryConfig()
    const resolved = await resolveCwd(optionalStr(p, 'cwd', 4096))
    const authorized = await authorizePath(resolved.cwd, requested, config)
    const list = await storage.listBackups(authorized.absolute)
    const capped = util.capList(list, limit)
    return { available: true, path: authorized.absolute, items: capped.items, total: capped.total, truncated: capped.truncated }
  }

  /** @param {unknown} params @returns {Promise<Record<string, any>>} */
  async function restoreMethod(params, context) {
    discoverCache.clear()
    const p = util.paramsObject(params)
    if (context?.perm?.authenticated !== true) throw forbidden('恢复需要已认证的本地请求')
    const requested = util.strParam(p, 'path', { max: 4096 })
    const name = util.strParam(p, 'name', { max: 200 })
    const config = await discoveryConfig()
    const resolved = await resolveCwd(optionalStr(p, 'cwd', 4096))
    const authorized = await authorizePath(resolved.cwd, requested, config)
    const backup = await storage.readBackup(authorized.absolute, name)
    const current = await loadFile(authorized.absolute, config.maxSourceBytes)
    if (!current.available) throw notFound('当前文件不可写', { hint: String(current.reason ?? '') })
    const policy = sandboxPolicy(resolved.session)
    const result = await savePipeline({
      cwd: resolved.cwd,
      config,
      absolute: authorized.absolute,
      displayPath: authorizationDisplay(resolved.cwd, authorized),
      content: backup.text,
      expectedHash: current.hash,
      force: false,
      note: `restore:${name}`,
      policy,
      op: 'agents.restore',
    })
    return { ...result, restoredFrom: name, backupOfCurrent: result.backup }
  }

  /** @param {unknown} params @returns {Promise<Record<string, any>>} */
  async function diffMethod(params) {
    const p = util.paramsObject(params)
    const requested = util.strParam(p, 'path', { max: 4096 })
    const from = util.strParam(p, 'from', { max: 200, required: false, fallback: 'current' })
    const to = util.strParam(p, 'to', { max: 200, required: false, fallback: 'current' })
    const context = util.numParam(p, 'context', { min: 0, max: 20, fallback: 3 })
    const inline = p.content === undefined || p.content === null ? undefined : util.strParam(p, 'content', { max: MAX_EDIT_CHARS })
    const config = await discoveryConfig()
    const resolved = await resolveCwd(optionalStr(p, 'cwd', 4096))
    const authorized = await authorizePath(resolved.cwd, requested, config)
    const current = await loadFile(authorized.absolute, config.maxSourceBytes)
    if (!current.available) throw notFound('指令文件不可读', { hint: String(current.reason ?? '') })

    /** @param {string} reference @returns {Promise<{ text: string, label: string }>} */
    async function resolveSide(reference) {
      if (reference === 'current') return { text: current.text, label: '磁盘当前内容' }
      const backup = await storage.readBackup(authorized.absolute, reference)
      return { text: backup.text, label: `备份 ${reference}` }
    }
    const beforeSide = inline !== undefined ? { text: current.text, label: '磁盘当前内容' }
      : await resolveSide(from)
    const afterSide = inline !== undefined ? { text: inline, label: '编辑器内容' } : await resolveSide(to)
    const diff = unifiedDiff(beforeSide.text, afterSide.text, {
      context,
      fromLabel: beforeSide.label,
      toLabel: afterSide.label,
    })
    return {
      available: true,
      path: authorized.absolute,
      from: inline !== undefined ? 'current' : from,
      to: inline !== undefined ? 'editor-content' : to,
      diff: diff.text,
      stats: { added: diff.added, removed: diff.removed },
      added: diff.added,
      removed: diff.removed,
      nextBytes: inline !== undefined
        ? Buffer.byteLength(preserveFormatting({ originalText: current.text, originalBom: current.bom === true, incoming: inline }).text, 'utf8')
        : current.size,
      hunkCount: diff.hunkCount,
      exact: diff.exact,
      truncated: diff.truncated,
    }
  }

  /** @param {unknown} params @returns {Promise<Record<string, any>>} */
  async function validateMethod(params) {
    const p = util.paramsObject(params)
    const requestedPath = p.path === undefined || p.path === null ? undefined : util.strParam(p, 'path', { max: 4096 })
    const resolved = await resolveCwd(optionalStr(p, 'cwd', 4096))
    const result = await validateChain({ cwd: resolved.cwd, session: resolved.session, requestedPath })
    return { ...result, cwdSource: resolved.source }
  }

  /** @param {unknown} params @returns {Promise<Record<string, any>>} */
  async function summaryMethod() {
    try {
      const resolved = await resolveCwd()
      const chainData = await discover({ cwd: resolved.cwd, session: resolved.session })
      const ignored = await ignoredMap()
      /** @type {Array<Record<string, unknown>>} */
      const issues = []
      for (const item of chainData.items) {
        if (item.available !== true) continue
        issues.push(...await checkItem(item, ignored, chainData.cwd))
      }
      for (const entry of chainData.items.length === 0 ? [] : [
        { budget: chainData.chains.userGlobal, label: '用户全局', anchor: chainData.items[0] },
        { budget: chainData.chains.project, label: '项目', anchor: chainData.items.at(-1) },
      ]) {
        const issue = budgetIssue({ budget: entry.budget, label: entry.label, file: entry.anchor ?? {} })
        if (issue === null) continue
        const anchor = entry.anchor ?? {}
        issue.file = anchor.path ?? ''
        issue.path = anchor.path ?? ''
        issues.push(...fingerprintIssues([issue], String(anchor.path ?? ''), {}))
      }
      const counts = countIssues(issues)
      const readable = chainData.items.filter((item) => item.available === true)
      const backups = await storage.countBackups().catch(() => null)
      return {
        available: true,
        cwd: chainData.cwd,
        projectRoot: chainData.projectRoot,
        files: {
          total: chainData.items.length,
          readable: readable.length,
          effective: readable.filter((item) => item.inEffectiveChain).length,
          deduped: readable.filter((item) => item.deduped).length,
          unavailable: chainData.items.length - readable.length,
        },
        issues: { error: counts.error, warn: counts.warn, info: counts.info, ignored: counts.ignored },
        bytes: {
          total: chainData.chains.userGlobal.bytes + chainData.chains.project.bytes,
          userGlobal: chainData.chains.userGlobal.bytes,
          project: chainData.chains.project.bytes,
          maxBytes: chainData.config.maxBytes,
          maxBytesSource: chainData.config.maxBytesSource,
        },
        overBudget: chainData.chains.userGlobal.fits === false || chainData.chains.project.fits === false,
        backups,
        warnings: chainData.warnings,
      }
    } catch (error) {
      return {
        available: false,
        reason: `读取指令链失败：${String(error?.message ?? error).slice(0, 200)}`,
        hint: '模块 A 需要 fs 或可读的会话工作目录',
      }
    }
  }

  /** @param {unknown} params @returns {Promise<Record<string, any>>} */
  async function ignoredMethod(params, context) {
    discoverCache.clear()
    const p = util.paramsObject(params)
    const requested = util.strParam(p, 'path', { max: 4096 })
    const fingerprint = p.fingerprint === undefined || p.fingerprint === null
      ? undefined
      : util.strParam(p, 'fingerprint', { max: 64 })
    const remove = util.boolParam(p, 'remove', false)
    const config = await discoveryConfig()
    const resolved = await resolveCwd(optionalStr(p, 'cwd', 4096))
    const authorized = await authorizePath(resolved.cwd, requested, config)
    const fileKey = backupKey(authorized.absolute)

    if (fingerprint !== undefined) {
      if (context?.perm?.authenticated !== true) throw forbidden('修改忽略列表需要已认证的本地请求')
      if (!/^[0-9a-f]{8,64}$/.test(fingerprint)) throw badRequest('fingerprint 格式非法')
      await storage.updateState((state) => {
        const agents = state.agents !== null && typeof state.agents === 'object' ? state.agents : {}
        const map = agents.ignoredIssues !== null && typeof agents.ignoredIssues === 'object' ? agents.ignoredIssues : {}
        const records = map[fileKey] !== null && typeof map[fileKey] === 'object' ? map[fileKey] : {}
        if (remove) delete records[fingerprint]
        else records[fingerprint] = { createdAt: new Date().toISOString(), path: authorized.absolute }
        map[fileKey] = records
        agents.ignoredIssues = map
        state.agents = agents
        return state
      })
      await storage.audit({ op: remove ? 'agents.unignore' : 'agents.ignore', target: authorized.absolute, result: 'ok', detail: fingerprint }).catch(() => {})
    }

    const map = await ignoredMap()
    const records = map[fileKey] ?? {}
    const items = Object.entries(records).map(([key, value]) => ({
      fingerprint: key,
      createdAt: typeof value?.createdAt === 'string' ? value.createdAt : null,
    }))
    return { available: true, path: authorized.absolute, items, total: items.length }
  }

  /* ---------------------------------------------------------------------- */
  /* Module                                                                 */
  /* ---------------------------------------------------------------------- */

  return {
    id: 'agents',
    title: 'nav.agents',
    order: 20,
    requires: ['fs'],
    async init() {
      // Read-only warm-up: only a genuinely missing capability is worth a warning
      // here; the budget source is resolved lazily per request (the config editor
      // may still be mounting while modules initialise).
      if (core.caps.get('fs').present !== true) {
        core.log.warn('宿主未提供 fs 服务：AGENTS.md 编辑降级为本机原子写，无宿主 version 乐观锁')
      }
    },
    probe: () => {
      const fs = fsService()
      if (fs === undefined) {
        return { state: 'PARTIAL', detail: '宿主未提供 fs 服务：读取/写入降级为本机文件系统，失去宿主 version 乐观锁' }
      }
      if (service('sessionQuery') === undefined && service('sessions') === undefined) {
        return { state: 'PARTIAL', detail: '宿主未提供会话服务：工作目录回退到默认目录，指令链可能不是当前会话的' }
      }
      return { state: 'FULL', detail: '' }
    },
    methods: {
      'agents.files': async (params) => filesMethod(params),
      'agents.render': async (params) => renderMethod(util.paramsObject(params)),
      'agents.list': async (params) => filesMethod(params),
      'agents.read': async (params) => readMethod(params),
      'agents.save': async (params, context) => saveMethod(params, context),
      'agents.backups': async (params) => backupsMethod(params),
      'agents.restore': async (params, context) => restoreMethod(params, context),
      'agents.diff': async (params) => diffMethod(params),
      'agents.validate': async (params) => validateMethod(params),
      'agents.ignored': async (params, context) => ignoredMethod(params, context),
      'agents.summary': async () => summaryMethod(),
    },
  }
}
