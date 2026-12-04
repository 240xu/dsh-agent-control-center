/**
 * K · Workspace package — archive a workspace into one ZIP the browser downloads.
 *
 * The host already exports the current session's log as a ZIP (`/export`), so this
 * module covers the other question: "give me the files this session worked on".
 * It walks the workspace through the host `fs` service (never around it), skips
 * what a package should not carry, and reports exactly what was left out instead
 * of silently dropping it.
 *
 * @module dsh-agent-control-center/modules/workspace
 */

import { createReadStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { writeFileAtomic } from '../core/atomic.js'
import { ZipWriter, ZIP_MAX_ENTRIES } from '../core/zip.js'

/** Never packed: version control, dependency trees and build output. */
const DEFAULT_IGNORE = Object.freeze([
  '.git', '.hg', '.svn', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', '.turbo',
  '.cache', '.venv', 'venv', '__pycache__', '.pytest_cache', 'target', 'coverage', '.gradle',
  '.idea', '.vscode', '.DS_Store',
])

const MAX_FILES = 5_000
const MAX_TOTAL_BYTES = 256 * 1024 * 1024
const MAX_FILE_BYTES = 32 * 1024 * 1024
const MAX_DEPTH = 24
const MAX_PATTERNS = 40
const PATTERN_MAX_LENGTH = 64

/**
 * @param {import('../core/index.js').Core} core
 * @returns {Record<string, any>}
 */
export default function createWorkspaceModule(core) {
  const log = core.log
  /** Module-level progress: one package at a time, so one state document. */
  let job = null

  /** @returns {unknown} one host service, or undefined when the host does not expose it */
  function service(name) {
    try {
      return core.ctx.get(name)
    } catch {
      return undefined
    }
  }

  /** @returns {string} */
  function message(error) {
    return error instanceof Error ? error.message : String(error)
  }

  /** @returns {any} */
  function fsService() {
    const fs = service('fs')
    if (fs === undefined || fs === null) return undefined
    if (typeof fs.resolve !== 'function' || typeof fs.listDir !== 'function' || typeof fs.readBytes !== 'function') return undefined
    return fs
  }

  /** @returns {string[]} the ignore list, with the stored overrides applied */
  async function ignorePatterns() {
    let stored = null
    try {
      const state = await core.storage.readState()
      const settings = state !== null && typeof state === 'object' && state.settings !== null && typeof state.settings === 'object' ? state.settings : {}
      const pack = settings.workspacePack !== null && typeof settings.workspacePack === 'object' ? settings.workspacePack : {}
      stored = Array.isArray(pack.ignore) ? pack.ignore.filter((value) => typeof value === 'string' && value.length > 0).slice(0, MAX_PATTERNS) : null
    } catch {
      stored = null
    }
    return stored ?? [...DEFAULT_IGNORE]
  }

  /** @param {string} name @param {string[]} patterns */
  function ignored(name, patterns) {
    for (const pattern of patterns) {
      if (pattern === name) return true
      // A trailing `*` covers prefixes such as `.artifacts*`; nothing fancier is
      // claimed, because a half-implemented glob is worse than a stated subset.
      if (pattern.endsWith('*') && name.startsWith(pattern.slice(0, -1))) return true
    }
    return false
  }

  /**
   * Workspace roots this deployment has actually used, newest first. They come
   * from session headers, so the list is observed rather than guessed.
   * @returns {Promise<Array<{ path: string, sessions: number, lastUsedAt: number | null }>>}
   */
  async function workspaceRoots() {
    const sessionQuery = service('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery?.listSessions !== 'function') return []
    let records
    try {
      records = await sessionQuery.listSessions()
    } catch (error) {
      log.warn(`无法读取会话列表来定位工作区：${message(error)}`)
      return []
    }
    /** @type {Map<string, { sessions: number, lastUsedAt: number | null }>} */
    const seen = new Map()
    for (const record of Array.isArray(records) ? records : []) {
      const header = record?.header ?? record
      const cwd = typeof header?.cwd === 'string' && header.cwd.startsWith('/') ? header.cwd : null
      if (cwd === null) continue
      const updatedAt = typeof header?.updatedAt === 'number' ? header.updatedAt : null
      const existing = seen.get(cwd)
      if (existing === undefined) seen.set(cwd, { sessions: 1, lastUsedAt: updatedAt })
      else {
        existing.sessions += 1
        if (updatedAt !== null && (existing.lastUsedAt === null || updatedAt > existing.lastUsedAt)) existing.lastUsedAt = updatedAt
      }
    }
    return [...seen.entries()]
      .map(([root, value]) => ({ path: root, sessions: value.sessions, lastUsedAt: value.lastUsedAt }))
      .sort((left, right) => (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0) || right.sessions - left.sessions)
      .slice(0, 20)
  }

  /**
   * Walk one workspace and report what a package would contain. No file bytes are
   * read here: sizes come from the directory listing, so this is cheap enough to
   * run on every page load.
   * @param {{ root: string, patterns: string[] }} input
   * @returns {Promise<Record<string, any>>}
   */
  async function scan(input) {
    const fs = fsService()
    if (fs === undefined) return { ok: false, code: 'fs-unavailable', detail: '宿主未提供 fs 服务（listDir/readBytes），无法读取工作区' }
    let target
    try {
      target = await fs.resolve(input.root)
    } catch (error) {
      return { ok: false, code: 'unresolved', detail: `无法解析工作区路径：${message(error)}` }
    }
    if (target === undefined || target === null) return { ok: false, code: 'unresolved', detail: '工作区路径无法解析为宿主可读的目标' }
    const skipped = { ignored: 0, other: 0, oversize: 0, overLimit: 0, unreadable: 0 }
    /** @type {Array<{ target: unknown, name: string, size: number }>} */
    const files = []
    let bytes = 0
    let truncated = false

    /** @param {any} node @param {string} prefix @param {number} depth */
    const walk = async (node, prefix, depth) => {
      if (truncated || depth > MAX_DEPTH) {
        skipped.overLimit += 1
        return
      }
      let entries
      try {
        entries = await fs.listDir(node)
      } catch {
        skipped.unreadable += 1
        return
      }
      const sorted = (Array.isArray(entries) ? entries : []).slice().sort((left, right) => String(left?.name ?? '').localeCompare(String(right?.name ?? '')))
      for (const entry of sorted) {
        if (truncated) return
        const name = typeof entry?.name === 'string' ? entry.name : ''
        if (name === '' || name === '.' || name === '..') continue
        if (ignored(name, input.patterns)) {
          skipped.ignored += 1
          continue
        }
        if (entry.type === 'directory') {
          await walk(entry.target, `${prefix}${name}/`, depth + 1)
          continue
        }
        if (entry.type !== 'file') {
          skipped.other += 1
          continue
        }
        const size = typeof entry.size === 'number' && Number.isFinite(entry.size) ? entry.size : null
        if (size !== null && size > MAX_FILE_BYTES) {
          skipped.oversize += 1
          continue
        }
        if (files.length >= MAX_FILES || bytes + (size ?? 0) > MAX_TOTAL_BYTES) {
          skipped.overLimit += 1
          truncated = true
          return
        }
        files.push({ target: entry.target, name: `${prefix}${name}`, size: size ?? 0 })
        bytes += size ?? 0
      }
    }

    await walk(target, '', 0)
    return {
      ok: true,
      root: input.root,
      files: files.length,
      bytes,
      skipped,
      truncated,
      limits: { files: MAX_FILES, bytes: MAX_TOTAL_BYTES, fileBytes: MAX_FILE_BYTES, depth: MAX_DEPTH, entries: ZIP_MAX_ENTRIES },
    }
  }

  /** @param {unknown} params @returns {string[]} */
  function patternsFrom(params) {
    const p = core.util.paramsObject(params)
    if (!Array.isArray(p.ignore)) return []
    return p.ignore
      .filter((value) => typeof value === 'string')
      .map((value) => value.trim())
      .filter((value) => value.length > 0 && value.length <= PATTERN_MAX_LENGTH && !value.includes('/') && value !== '.' && value !== '..')
      .slice(0, MAX_PATTERNS)
  }

  /**
   * Build the archive in the background. One package at a time keeps the progress
   * document honest and bounds memory; a second request while one runs is refused
   * rather than silently queued.
   * @param {{ root: string, patterns: string[] }} input
   */
  async function build(input) {
    const fs = fsService()
    const token = core.util.nowIso().replace(/[^0-9]/g, '')
    job = { state: 'scanning', token, root: input.root, done: 0, total: 0, bytes: 0, archiveBytes: 0, error: null, startedAt: Date.now(), files: 0, skipped: {}, truncated: false }
    const file = path.join(core.storage.paths.tmp, `pack-${token}.zip`)
    void (async () => {
      try {
        const summary = await scan(input)
        if (summary.ok !== true) throw new Error(String(summary.detail ?? '扫描失败'))
        job.total = summary.files
        job.skipped = summary.skipped
        job.truncated = summary.truncated === true
        const writer = new ZipWriter({ deflate: (bytes) => deflateRawSync(bytes, { level: 6 }) })
        /** @type {Uint8Array[]} */
        const chunks = []
        let written = 0
        let index = 0
        const walkAgain = async (node, prefix, depth) => {
          if (depth > MAX_DEPTH) return
          const entries = await fs.listDir(node).catch(() => [])
          const sorted = (Array.isArray(entries) ? entries : []).slice().sort((left, right) => String(left?.name ?? '').localeCompare(String(right?.name ?? '')))
          for (const entry of sorted) {
            if (job.state === 'cancelled') return
            const name = typeof entry?.name === 'string' ? entry.name : ''
            if (name === '' || name === '.' || name === '..') continue
            if (ignored(name, input.patterns)) continue
            if (entry.type === 'directory') {
              await walkAgain(entry.target, `${prefix}${name}/`, depth + 1)
              continue
            }
            if (entry.type !== 'file') continue
            if (index >= summary.files) return
            index += 1
            let body
            try {
              body = await fs.readBytes(entry.target, undefined, MAX_FILE_BYTES)
            } catch {
              job.skipped = { ...job.skipped, unreadable: (job.skipped.unreadable ?? 0) + 1 }
              continue
            }
            const bytes = body instanceof Uint8Array ? body : new Uint8Array(body ?? [])
            await writer.add(`${prefix}${name}`, bytes)
            written += bytes.length
            job.done = index
            job.bytes = written
          }
        }
        await walkAgain(await fs.resolve(input.root), '', 0)
        const archive = writer.finish()
        for (const chunk of archive) chunks.push(chunk)
        const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
        const buffer = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total)
        await writeFileAtomic(file, buffer)
        job.files = writer.entries.length
        job.archiveBytes = total
        job.state = 'ready'
      } catch (error) {
        job.error = message(error)
        job.state = 'failed'
        log.warn(`工作区打包失败：${job.error}`)
      }
    })()
    return { ok: true, token, state: job.state }
  }

  /** Delete the archive of the last run, keeping the progress record. */
  async function clearArchive() {
    if (job === null || typeof job.token !== 'string') return
    try {
      await rm(path.join(core.storage.paths.tmp, `pack-${job.token}.zip`), { force: true })
    } catch (error) {
      log.warn(`清理打包产物失败：${message(error)}`)
    }
  }

  return {
    id: 'workspace',
    title: 'nav.workspace',
    order: 20,
    requires: ['fs'],
    probe: () => {
      const fs = fsService()
      if (fs === undefined) return { state: 'BLOCKED', detail: '宿主未提供 fs 服务（listDir/readBytes）' }
      return { state: 'FULL', detail: '' }
    },
    methods: {
      /** Compact figures for the Overview page: roots known, and the last package. */
      'workspace.summary': async () => {
        const roots = await workspaceRoots()
        return {
          roots: roots.length,
          root: roots[0]?.path ?? null,
          sessions: roots.reduce((sum, entry) => sum + entry.sessions, 0),
          job: job === null ? null : { state: job.state, files: job.files ?? 0, archiveBytes: job.archiveBytes ?? 0 },
          limits: { files: MAX_FILES, bytes: MAX_TOTAL_BYTES },
        }
      },
      /** Observed workspace roots plus the ignore list a package would use. */
      'workspace.pack.info': async () => {
        const patterns = await ignorePatterns()
        const roots = await workspaceRoots()
        return {
          roots,
          ignore: patterns,
          defaults: [...DEFAULT_IGNORE],
          limits: { files: MAX_FILES, bytes: MAX_TOTAL_BYTES, fileBytes: MAX_FILE_BYTES, depth: MAX_DEPTH },
          job: job === null ? null : { ...job },
        }
      },
      /** Dry run: what a package of this workspace would contain. */
      'workspace.pack.scan': async (params) => {
        const p = core.util.paramsObject(params)
        const root = String(core.util.strParam(p, 'root', { required: true, max: 4096 }))
        const patterns = patternsFrom(params)
        const effective = patterns.length > 0 ? patterns : await ignorePatterns()
        const summary = await scan({ root, patterns: effective })
        return { ...summary, ignore: effective }
      },
      /** Persist the ignore list so a scan and a build agree. */
      'workspace.pack.setIgnore': async (params) => {
        const patterns = patternsFrom(params)
        const allowed = patterns.filter((value) => !value.includes('*') || value.endsWith('*'))
        const effective = allowed.length > 0 ? allowed : [...DEFAULT_IGNORE]
        await core.storage.updateState((state) => {
          const settings = state.settings !== null && typeof state.settings === 'object' ? state.settings : {}
          settings.workspacePack = { ...(settings.workspacePack ?? {}), ignore: effective }
          state.settings = settings
          return state
        })
        await core.storage.audit({ op: 'workspace.pack.setIgnore', target: 'settings', result: 'ok', detail: `count=${effective.length}` }).catch(() => {})
        return { ignore: effective }
      },
      /** Start building; refuses while another package is still running. */
      'workspace.pack.start': async (params) => {
        if (job !== null && (job.state === 'scanning' || job.state === 'running')) {
          throw core.errors.conflict('已有一个打包任务在进行', { hint: '等它完成或先取消' })
        }
        const p = core.util.paramsObject(params)
        const root = String(core.util.strParam(p, 'root', { required: true, max: 4096 }))
        const patterns = patternsFrom(params)
        const effective = patterns.length > 0 ? patterns : await ignorePatterns()
        await core.storage.ensureLayout()
        await core.storage.audit({ op: 'workspace.pack.start', target: root, result: 'ok', detail: `ignore=${effective.length}` }).catch(() => {})
        return await build({ root, patterns: effective })
      },
      /** Progress of the current (or last) package. */
      'workspace.pack.status': () => ({ job: job === null ? null : { ...job } }),
      /** Stop the running build; the partial archive is not served. */
      'workspace.pack.cancel': () => {
        if (job !== null && (job.state === 'scanning' || job.state === 'running')) {
          job.state = 'cancelled'
          return { ok: true, cancelled: true }
        }
        return { ok: true, cancelled: false }
      },
      /** Drop the archive once the user is done with it. */
      'workspace.pack.clear': async () => {
        await clearArchive()
        if (job !== null && job.state === 'ready') job = null
        return { ok: true }
      },
    },
    /**
     * Stream a finished archive. The HTTP layer already applied the host's
     * admission and the plugin's browser-auth check before calling this.
     * @param {import('node:http').IncomingMessage} request
     * @param {import('node:http').ServerResponse} response
     * @param {URL} url
     */
    async download(request, response, url) {
      const token = url.searchParams.get('token') ?? ''
      if (job === null || job.state !== 'ready' || job.token !== token) {
        response.statusCode = 404
        response.setHeader('content-type', 'text/plain; charset=utf-8')
        response.end('no such package')
        return
      }
      const file = path.join(core.storage.paths.tmp, `pack-${token}.zip`)
      const name = `workspace-${token.slice(0, 8)}.zip`
      response.statusCode = 200
      response.setHeader('content-type', 'application/zip')
      response.setHeader('content-disposition', `attachment; filename="${name}"`)
      response.setHeader('cache-control', 'no-store')
      response.setHeader('content-length', String(job.archiveBytes))
      const stream = createReadStream(file)
      stream.on('error', () => {
        if (!response.headersSent) response.statusCode = 500
        response.end()
      })
      stream.pipe(response)
    },
  }
}
