/**
 * Cross-process lock for plugin storage.
 *
 * Every DSH process on one `$DSH_HOME` shares `~/.dsh/dsh-agent-control-center`,
 * so an in-process promise chain is not enough: the GUI and a headless instance
 * can read a document, merge it, and write it back at the same moment, and the
 * later writer silently wins. This module adds a lock file per storage section:
 *
 * - acquire with `open(..., 'wx')`, which is atomic on every POSIX filesystem;
 * - wait with bounded retries, then fail as `notReady` instead of writing blind;
 * - recover a lock whose file is older than `staleMs` (a crashed process cannot
 *   release it, and a lock must never wedge the plugin forever);
 * - release by unlinking, tolerating a file that a stale reclaimer already removed.
 *
 * It is advisory between this plugin's own processes on this machine, which is
 * exactly the scope of the shared directory.
 *
 * @module dsh-agent-control-center/core/lockfile
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdir, open, readFile, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

/** Sections held by the current async context, for re-entrant calls. */
const heldContext = new AsyncLocalStorage()

/** A lock older than this is considered abandoned by a crashed process. */
export const DEFAULT_STALE_MS = 15_000
/** How long one caller waits for another process before giving up. */
export const DEFAULT_TIMEOUT_MS = 5_000
const RETRY_MIN_MS = 8
const RETRY_MAX_MS = 40

/** @param {string} kind @returns {string} */
function lockFileName(kind) {
  // Storage sections are `state`, `ledger`, `audit`, `templates`, `agents:<key>`;
  // the file name keeps them apart without allowing path traversal.
  return `${String(kind).replace(/[^A-Za-z0-9._-]+/g, '-')}.lock`
}

/** @param {number} ms @returns {Promise<void>} */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * @param {string} file
 * @returns {Promise<{ pid: number | null, at: number | null } | null>} the holder, or null when free
 */
async function holderOf(file) {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  const [pidText, atText] = String(raw).trim().split(/\s+/)
  const pid = Number(pidText)
  const at = Number(atText)
  return { pid: Number.isFinite(pid) ? pid : null, at: Number.isFinite(at) ? at : null }
}

/**
 * Acquire one lock file, waiting for the current holder if necessary.
 * @param {string} directory lock directory
 * @param {string} kind section name
 * @param {{ timeoutMs?: number, staleMs?: number, now?: () => number }} [options]
 * @returns {Promise<() => Promise<void>>} release function
 */
export async function acquireLock(directory, kind, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS
  const now = options.now ?? Date.now
  const file = path.join(directory, lockFileName(kind))
  await mkdir(directory, { recursive: true })
  const startedAt = now()
  for (;;) {
    try {
      const handle = await open(file, 'wx', 0o600)
      try {
        await handle.writeFile(`${process.pid} ${now()}\n`)
      } finally {
        await handle.close()
      }
      let released = false
      return async function release() {
        if (released) return
        released = true
        try {
          await unlink(file)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      // A crashed holder leaves the file behind; reclaim it once it is stale.
      let ageMs
      try {
        const info = await stat(file)
        ageMs = now() - info.mtimeMs
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue
        throw statError
      }
      if (ageMs > staleMs) {
        const holder = await holderOf(file)
        // Only remove the file we observed as stale: a fresh holder may have
        // replaced it between stat and unlink.
        try {
          const again = await stat(file)
          if (now() - again.mtimeMs > staleMs) await unlink(file)
        } catch (unlinkError) {
          if (unlinkError?.code !== 'ENOENT') throw unlinkError
        }
        if (holder !== null && holder.pid !== null) {
          // Best effort: a dead holder is not this process's problem any more.
        }
        continue
      }
      if (now() - startedAt >= timeoutMs) {
        const holder = await holderOf(file)
        const where = holder?.pid === null || holder?.pid === undefined ? '未知进程' : `PID ${holder.pid}`
        const failure = new Error(`存储正被另一个 DSH 进程占用（${where}），已放弃本次写入`)
        failure.code = 'storage_busy'
        throw failure
      }
      await delay(RETRY_MIN_MS + Math.floor(Math.random() * (RETRY_MAX_MS - RETRY_MIN_MS)))
    }
  }
}

/**
 * Run `operation` under a cross-process lock. Re-entrant calls for the same
 * section in one async context run directly, so a nested helper never waits on
 * its own outer lock.
 * @param {string} directory
 * @param {string} kind
 * @param {() => Promise<any>} operation
 * @param {{ timeoutMs?: number, staleMs?: number, now?: () => number, current?: () => Record<string, boolean> | undefined, run?: (held: Record<string, boolean>, fn: () => Promise<any>) => Promise<any> }} [options]
 * @returns {Promise<any>}
 */
export async function withFileLock(directory, kind, operation, options = {}) {
  const current = options.current?.() ?? heldContext.getStore()
  if (current !== undefined && current[kind] === true) return operation()
  const release = await acquireLock(directory, kind, options)
  const heldKinds = { ...(current ?? {}), [kind]: true }
  try {
    return options.run === undefined
      ? await heldContext.run(heldKinds, operation)
      : await options.run(heldKinds, operation)
  } finally {
    await release()
  }
}
