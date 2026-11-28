/**
 * Atomic file primitives: every persistent document is written to a sibling
 * temporary file, synced, then renamed over the target so a crash never leaves
 * a half-written file. Reads tolerate missing and corrupt files.
 * @module dsh-agent-control-center/core/atomic
 */
import { open, mkdir, readFile, readdir, realpath, rename, rm, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { sha256Hex } from './util.js'

/** @param {string} dir @param {number} [mode] @returns {Promise<void>} */
export async function ensureDir(dir, mode = 0o700) {
  await mkdir(dir, { recursive: true, mode })
}

/**
 * Write `data` to `file` atomically.
 * @param {string} file
 * @param {string | Uint8Array} data
 * @param {{ mode?: number }} [options]
 * @returns {Promise<void>}
 */
export async function writeFileAtomic(file, data, options = {}) {
  const dir = path.dirname(file)
  await ensureDir(dir)
  const tmp = path.join(
    dir,
    `.${path.basename(file)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`,
  )
  let handle
  try {
    handle = await open(tmp, 'w', options.mode ?? 0o600)
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    if (handle !== undefined) await handle.close()
  }
  try {
    await rename(tmp, file)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
  await syncDir(dir)
}

/**
 * Best-effort directory fsync so the rename itself survives power loss.
 * @param {string} dir
 * @returns {Promise<void>}
 */
async function syncDir(dir) {
  let handle
  try {
    handle = await open(dir, 'r')
    await handle.sync()
  } catch {
    // Directory fsync is unavailable on some filesystems; the rename above is
    // still atomic against process crashes, which is the guarantee we need.
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
  }
}

/**
 * @param {string} file
 * @param {{ mode?: number }} [options]
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(file, value, options = {}) {
  await writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, options)
}

/**
 * Read one text file without throwing on absence.
 * @param {string} file
 * @returns {Promise<{ exists: false } | { exists: true, text: string, bytes: number, hash: string, mtimeMs: number, mode: number }>}
 */
export async function readTextSafe(file) {
  try {
    const [buffer, info] = await Promise.all([readFile(file), stat(file)])
    return {
      exists: true,
      text: buffer.toString('utf8'),
      bytes: buffer.byteLength,
      hash: sha256Hex(buffer),
      mtimeMs: info.mtimeMs,
      mode: info.mode & 0o777,
    }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { exists: false }
    throw error
  }
}

/**
 * Read a JSON document, quarantining a corrupt one instead of failing the
 * caller. A document with an unknown higher `version` is returned untouched so
 * the owner can switch to read-only mode.
 * @param {string} file
 * @param {{ fallback: unknown, log?: (message: string) => void }} options
 * @returns {Promise<{ value: unknown, corrupted: boolean, missing: boolean }>}
 */
export async function readJsonSafe(file, options) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { value: options.fallback, corrupted: false, missing: true }
    }
    throw error
  }
  try {
    return { value: JSON.parse(text), corrupted: false, missing: false }
  } catch (error) {
    const quarantine = `${file}.corrupt.${Date.now()}`
    await rename(file, quarantine).catch(() => {})
    options.log?.(`corrupt document quarantined: ${path.basename(file)} -> ${path.basename(quarantine)}`)
    return { value: options.fallback, corrupted: true, missing: false }
  }
}

/**
 * @param {string} dir
 * @returns {Promise<Array<{ name: string, path: string, isFile: boolean, isDirectory: boolean, size: number, mtimeMs: number }>>}
 */
export async function listDirSafe(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return []
    throw error
  }
  const out = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    let info
    try {
      info = await stat(full)
    } catch {
      continue
    }
    out.push({
      name: entry.name,
      path: full,
      isFile: info.isFile(),
      isDirectory: info.isDirectory(),
      size: info.size,
      mtimeMs: info.mtimeMs,
    })
  }
  out.sort((left, right) => left.name.localeCompare(right.name))
  return out
}

/** @param {string} file @returns {Promise<{ size: number, mtimeMs: number, isFile: boolean } | null>} */
export async function statSafe(file) {
  try {
    const info = await stat(file)
    return { size: info.size, mtimeMs: info.mtimeMs, isFile: info.isFile() }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null
    throw error
  }
}

/** @param {string} file @returns {Promise<void>} */
export async function removeFileSafe(file) {
  await rm(file, { force: true })
}

/** @param {string} target @returns {Promise<string | undefined>} */
export async function realpathSafe(target) {
  try {
    return await realpath(target)
  } catch {
    return undefined
  }
}

/** @param {string} file @returns {Promise<boolean>} */
export async function exists(file) {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}
