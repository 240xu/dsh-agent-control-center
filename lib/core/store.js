/**
 * Plugin-owned storage: one root under `$DSH_HOME`, atomic JSON documents with
 * `version` + migrations, an append-only audit ledger, per-file instruction
 * backups, and template documents. Every read-modify-write is serialized per
 * document kind so concurrent browser tabs cannot interleave.
 * @module dsh-agent-control-center/core/store
 */
import { appendFile, mkdir, rename, rm, unlink } from 'node:fs/promises'
import path from 'node:path'
import { ensureDir, listDirSafe, readJsonSafe, readTextSafe, statSafe, writeFileAtomic, writeJsonAtomic } from './atomic.js'
import { notReady, unsupported, badRequest } from './errors.js'
import { DEFAULT_STALE_MS, DEFAULT_TIMEOUT_MS, withFileLock } from './lockfile.js'
import { nowIso, redact, sha256Hex } from './util.js'

const STATE_VERSION = 1
const LEDGER_VERSION = 1
const AUDIT_MAX_BYTES = 4 * 1024 * 1024

/** @param {string} value @returns {string} a filesystem-safe slug */
export function slug(value) {
  const base = String(value)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return base.length > 0 ? base : 'file'
}

/** @param {string} filePath @returns {string} stable per-file backup key */
export function backupKey(filePath) {
  return `${slug(path.basename(filePath))}-${sha256Hex(filePath).slice(0, 10)}`
}

/**
 * @param {{
 *   root: string,
 *   log?: (message: string) => void,
 *   maxBackups?: number,
 * }} options
 */
export function createStore(options) {
  const root = path.resolve(options.root)
  const log = options.log ?? (() => {})
  let maxBackups = Math.max(1, options.maxBackups ?? 20)
  const paths = Object.freeze({
    root,
    state: path.join(root, 'state.json'),
    ledger: path.join(root, 'usage-ledger.json'),
    audit: path.join(root, 'audit.jsonl'),
    locks: path.join(root, 'locks'),
    backups: path.join(root, 'backups'),
    templates: path.join(root, 'templates'),
    cache: path.join(root, 'cache'),
    tmp: path.join(root, 'tmp'),
  })
  /** @type {Map<string, Promise<unknown>>} */
  const locks = new Map()

  async function ensureLayout() {
    for (const dir of [root, paths.backups, paths.templates, paths.cache, paths.tmp]) await ensureDir(dir)
  }

  /**
   * Serialize one document kind through a promise chain.
   * @template T
   * @param {string} kind
   * @param {() => Promise<T>} operation
   * @returns {Promise<T>}
   */
  function withLock(kind, operation) {
    const previous = locks.get(kind) ?? Promise.resolve()
    // Serialise this process first, then take the cross-process lock file: two
    // DSH instances share the same storage directory and must not interleave a
    // read-modify-write. Re-entrant calls are handled by the lock module.
    const run = () => withFileLock(paths.locks, kind, operation, {
      timeoutMs: options.lockTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      staleMs: options.lockStaleMs ?? DEFAULT_STALE_MS,
      now: options.now,
    })
    const next = previous.then(run, run)
    locks.set(
      kind,
      next.catch(() => {}),
    )
    return next
  }

  /** @returns {Record<string, unknown>} */
  function defaultState() {
    return {
      version: STATE_VERSION,
      createdAt: nowIso(),
      settings: {},
      agents: {},
      templates: {},
    }
  }

  /** @param {unknown} value @returns {Record<string, unknown>} */
  function normalizeState(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return defaultState()
    const doc = /** @type {Record<string, unknown>} */ (value)
    const version = typeof doc.version === 'number' ? doc.version : STATE_VERSION
    if (version > STATE_VERSION) {
      throw unsupported(`state.json 版本 ${version} 高于本插件支持的 ${STATE_VERSION}，已切换为只读`)
    }
    const base = defaultState()
    return {
      ...base,
      ...doc,
      version: STATE_VERSION,
      settings: (() => {
        const settings = { ...(typeof doc.settings === 'object' && doc.settings !== null ? doc.settings : {}) }
        const overrides = settings.configOverrides !== null && typeof settings.configOverrides === 'object' && !Array.isArray(settings.configOverrides)
          ? { ...settings.configOverrides }
          : {}
        // Migrate legacy `settings.limits.maxLogBytes` into the single configOverrides store.
        const legacyCap = settings.limits !== null && typeof settings.limits === 'object' ? settings.limits.maxLogBytes : undefined
        if (typeof legacyCap === 'number' && Number.isInteger(legacyCap) && legacyCap >= 1048576 && legacyCap <= 4294967296 && !Object.prototype.hasOwnProperty.call(overrides, 'usageMaxLogBytes')) {
          overrides.usageMaxLogBytes = legacyCap
        }
        settings.configOverrides = overrides
        delete settings.limits
        delete settings.workspacePack
        delete settings.exposeDelete
        delete settings.maxBackups
        delete settings.usageRetentionDays
        delete settings.aiAnalysisEnabled
        return settings
      })(),
      agents: (() => {
        const agents = { ...(typeof doc.agents === 'object' && doc.agents !== null ? doc.agents : {}) }
        delete agents.ignoredIssues
        delete agents.chainOverrides
        return agents
      })(),
      templates: { ...base.templates, ...(typeof doc.templates === 'object' && doc.templates !== null ? doc.templates : {}) },
    }
  }

  /** Fields that belonged to retired modules and are never written again. */
  function stripRetiredTopLevel(doc) {
    delete doc.trend
    delete doc.remote
    delete doc.chainOverrides
    delete doc.meta
    return doc
  }

  async function readState() {
    const result = await readJsonSafe(paths.state, { fallback: defaultState(), log })
    if (result.corrupted) log('state.json 损坏：已隔离并重建')
    return stripRetiredTopLevel(normalizeState(result.value))
  }

  /**
   * @param {(state: Record<string, unknown>) => Record<string, unknown> | void} mutate
   * @returns {Promise<Record<string, unknown>>}
   */
  async function updateState(mutate) {
    return withLock('state', async () => {
      const current = await readState()
      // A mutator may either return a replacement document or mutate the draft
      // it receives; both forms must persist, so the draft is kept when the
      // mutator returns nothing (its `void` return type documents that form).
      const working = structuredClone(current)
      const draft = mutate(working) ?? working
      const next = { ...draft, version: STATE_VERSION }
      await writeJsonAtomic(paths.state, next)
      return next
    })
  }

  /** @returns {Record<string, unknown>} */
  function defaultLedger() {
    // `routes` must exist on a fresh ledger: the fold only records a route when
    // the field is present, so a missing one silently loses the attribution a
    // restart depends on.
    return { version: LEDGER_VERSION, updatedAt: nowIso(), cursor: Object.create(null), routes: Object.create(null), days: Object.create(null) }
  }

  async function readLedger() {
    const result = await readJsonSafe(paths.ledger, { fallback: defaultLedger(), log })
    const value = result.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return defaultLedger()
    const doc = /** @type {Record<string, unknown>} */ (value)
    const version = typeof doc.version === 'number' ? doc.version : LEDGER_VERSION
    if (version > LEDGER_VERSION) throw unsupported(`usage-ledger.json 版本 ${version} 不受支持`)
    const base = defaultLedger()
    return {
      ...base,
      ...doc,
      version: LEDGER_VERSION,
      cursor: typeof doc.cursor === 'object' && doc.cursor !== null ? doc.cursor : Object.create(null),
      routes: typeof doc.routes === 'object' && doc.routes !== null ? doc.routes : Object.create(null),
      days: typeof doc.days === 'object' && doc.days !== null ? doc.days : Object.create(null),
    }
  }

  /**
   * @param {(ledger: Record<string, unknown>) => Record<string, unknown> | void} mutate
   * @returns {Promise<Record<string, unknown>>}
   */
  async function updateLedger(mutate) {
    return withLock('ledger', async () => {
      const current = await readLedger()
      const draft = mutate(current)
      const next = { ...draft, version: LEDGER_VERSION, updatedAt: nowIso() }
      await writeJsonAtomic(paths.ledger, next)
      return next
    })
  }

  /**
   * Append one audit record. Audit never stores file contents, session bodies,
   * or credentials — only the operation, the target path/id, and the outcome.
   * @param {{ op: string, target?: string, result: string, detail?: string }} entry
   * @returns {Promise<void>}
   */
  async function audit(entry) {
    // stat → rotate → append is one transaction: two requests auditing at the
    // same moment must not rotate away each other's record.
    return withLock('audit', async () => {
    await ensureDir(root)
    const size = await statSafe(paths.audit)
    if (size !== null && size.size > AUDIT_MAX_BYTES) {
      // Rotate once past the cap: the previous generation stays as `<audit>.1`.
      // Truncating in place used to discard every earlier record, which defeats
      // the purpose of an audit trail. A failed rotation must not lose the append.
      try {
        await rename(paths.audit, `${paths.audit}.1`)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error
      }
    }
    const record = {
      ts: nowIso(),
      op: String(entry.op ?? '').slice(0, 80),
      target: entry.target === undefined ? undefined : redact(entry.target, 300),
      result: String(entry.result ?? '').slice(0, 40),
      detail: entry.detail === undefined ? undefined : redact(entry.detail, 200),
    }
    await appendFile(paths.audit, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    })
  }

  /**
   * @param {string} filePath
   * @returns {Promise<string>} the per-file backup directory
   */
  async function backupDir(filePath) {
    const dir = path.join(paths.backups, backupKey(filePath))
    await ensureDir(dir)
    return dir
  }

  /**
   * Store the pre-write content of one instruction file.
   * @param {{ filePath: string, content: string, hash: string, note?: string }} input
   * @returns {Promise<{ name: string, createdAt: string }>}
   */
  async function addBackup(input) {
    const dir = await backupDir(input.filePath)
    const createdAt = nowIso()
    const stamp = createdAt.replace(/[:.]/g, '-')
    let name = `${stamp}.md`
    let counter = 1
    while ((await statSafe(path.join(dir, name))) !== null) {
      name = `${stamp}-${counter}.md`
      counter += 1
    }
    await writeFileAtomic(path.join(dir, name), input.content)
    await writeJsonAtomic(path.join(dir, `${name}.meta.json`), {
      version: 1,
      file: name,
      sourcePath: input.filePath,
      hash: input.hash,
      bytes: Buffer.byteLength(input.content, 'utf8'),
      createdAt,
      note: input.note ?? '',
    })
    await pruneBackups(input.filePath)
    return { name, createdAt }
  }

  /**
   * @param {string} filePath
   * @returns {Promise<Array<{ name: string, bytes: number, createdAt: string, hash: string, note: string }>>}
   */
  async function listBackups(filePath) {
    const dir = await backupDir(filePath)
    const entries = await listDirSafe(dir)
    const out = []
    for (const entry of entries) {
      if (!entry.isFile || !entry.name.endsWith('.md')) continue
      const meta = await readJsonSafe(path.join(dir, `${entry.name}.meta.json`), { fallback: undefined })
      const record = meta.value !== null && typeof meta.value === 'object' ? /** @type {Record<string, unknown>} */ (meta.value) : {}
      out.push({
        name: entry.name,
        bytes: entry.size,
        createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date(entry.mtimeMs).toISOString(),
        hash: typeof record.hash === 'string' ? record.hash : '',
        note: typeof record.note === 'string' ? record.note : '',
      })
    }
    out.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    return out
  }

  /**
   * @param {string} filePath
   * @param {string} name
   * @returns {Promise<{ text: string, hash: string, bytes: number }>}
   */
  async function readBackup(filePath, name) {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+\.md$/.test(name)) throw badRequest('备份文件名非法')
    const file = path.join(await backupDir(filePath), name)
    const result = await readTextSafe(file)
    if (!result.exists) throw notReady('备份文件不存在')
    return { text: result.text, hash: result.hash, bytes: result.bytes }
  }

  /** @returns {Promise<number>} total backup documents across every instruction file */
  async function countBackups() {
    const dirs = await listDirSafe(paths.backups)
    let total = 0
    for (const dir of dirs) {
      if (!dir.isDirectory) continue
      const files = await listDirSafe(dir.path)
      total += files.filter((file) => file.isFile && file.name.endsWith('.md')).length
    }
    return total
  }

  /** @param {string} filePath */
  async function pruneBackups(filePath) {
    const dir = await backupDir(filePath)
    const entries = await listDirSafe(dir)
    const docs = entries.filter((entry) => entry.isFile && entry.name.endsWith('.md'))
    docs.sort((left, right) => left.name.localeCompare(right.name))
    const excess = docs.length - maxBackups
    for (let index = 0; index < excess; index += 1) {
      const doc = docs[index]
      await unlink(doc.path).catch(() => {})
      await unlink(`${doc.path}.meta.json`).catch(() => {})
    }
  }

  /** @returns {Promise<Array<{ name: string, bytes: number, mtimeMs: number }>>} */
  async function listTemplateFiles() {
    await ensureDir(paths.templates)
    const entries = await listDirSafe(paths.templates)
    return entries.filter((entry) => entry.isFile && entry.name.endsWith('.json')).map((entry) => ({
      name: entry.name.slice(0, -5),
      bytes: entry.size,
      mtimeMs: entry.mtimeMs,
    }))
  }

  /**
   * @param {string} name
   * @returns {Promise<{ name: string, document: Record<string, unknown> }>}
   */
  async function readTemplate(name) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(name)) throw badRequest('模板名非法')
    const result = await readJsonSafe(path.join(paths.templates, `${name}.json`), { fallback: undefined })
    if (result.value === undefined) throw notReady('模板不存在')
    return { name, document: /** @type {Record<string, unknown>} */ (result.value) }
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} document
   * @returns {Promise<void>}
   */
  async function writeTemplate(name, document) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(name)) throw badRequest('模板名非法')
    await ensureDir(paths.templates)
    await writeJsonAtomic(path.join(paths.templates, `${name}.json`), document)
  }

  /** @param {string} name */
  async function deleteTemplate(name) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(name)) throw badRequest('模板名非法')
    await rm(path.join(paths.templates, `${name}.json`), { force: true })
  }

  /** @returns {Promise<void>} */
  async function clearTmp() {
    await mkdir(paths.tmp, { recursive: true })
    const entries = await listDirSafe(paths.tmp)
    for (const entry of entries) await rm(entry.path, { force: true, recursive: true })
  }

  return {
    paths,
    ensureLayout,
    /** Update the backup retention cap at runtime (Settings page override). */
    setMaxBackups(value) {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 200) {
        maxBackups = value
      }
    },
    withLock,
    readState,
    updateState,
    readLedger,
    updateLedger,
    audit,
    addBackup,
    listBackups,
    countBackups,
    readBackup,
    listTemplateFiles,
    readTemplate,
    writeTemplate,
    deleteTemplate,
    clearTmp,
    root,
  }
}
