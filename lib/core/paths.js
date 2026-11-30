/**
 * Path fence for every filesystem read/write the plugin performs. A path is
 * only usable after normalisation when it stays strictly inside an allowed
 * root; symlink escapes are resolved first, and a write additionally requires
 * the exact file to be part of the discovered allow-list.
 * @module dsh-agent-control-center/core/paths
 */
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { forbidden } from './errors.js'

/**
 * @param {string} root
 * @param {string} target
 * @returns {boolean} whether `target` is `root` or inside it
 */
export function isInside(root, target) {
  const normalRoot = path.resolve(root)
  const normalTarget = path.resolve(target)
  return normalTarget === normalRoot || normalTarget.startsWith(`${normalRoot}${path.sep}`)
}

/**
 * Resolve the real path of the nearest existing ancestor, then re-append the
 * missing tail. This lets the fence validate files that do not exist yet
 * without ever accepting a symlink escape.
 * @param {string} absolute
 * @returns {Promise<string>}
 */
async function realpathLenient(absolute) {
  const missing = []
  let current = path.resolve(absolute)
  for (;;) {
    try {
      const resolved = await realpath(current)
      return missing.length === 0 ? resolved : path.join(resolved, ...missing.reverse())
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(absolute)
      missing.push(path.basename(current))
      current = parent
    }
  }
}

/**
 * @param {{
 *   readRoots?: readonly string[],
 *   writeRoots?: readonly string[],
 *   log?: (message: string) => void,
 *   deny?: (absolute: string) => string | null,
 * }} options
 * @returns {{
 *   resolveRead(candidate: string, options?: { cwd?: string }): Promise<{ absolute: string, root: string }>,
 *   resolveWrite(candidate: string, allowList: ReadonlySet<string>): Promise<string>,
 *   assertInsideWriteRoots(absolute: string): Promise<string>,
 *   describeRoots(): { read: string[], write: string[] },
 * }}
 */
export function createPathFence(options) {
  const readRoots = (options.readRoots ?? []).filter((root) => typeof root === 'string' && path.isAbsolute(root))
  const writeRoots = (options.writeRoots ?? []).filter((root) => typeof root === 'string' && path.isAbsolute(root))
  const deny = typeof options.deny === 'function' ? options.deny : () => null
  /**
   * Each root's real path. A root may itself be a symlink (this checkout lives
   * behind one), and comparing a resolved target against a lexical root would
   * reject the whole subtree. Both spellings are accepted; the target is always
   * resolved first, so a symlink *inside* a root still cannot escape it.
   * @type {Map<string, string>}
   */
  const realRoots = new Map()
  /** @type {Promise<void>} */
  let rootsReady = Promise.resolve()

  /** @param {string} root @returns {void} */
  function resolveRootLater(root) {
    if (realRoots.has(root)) return
    realRoots.set(root, root)
    rootsReady = rootsReady.then(async () => {
      try {
        realRoots.set(root, await realpathLenient(root))
      } catch {
        // Keep the lexical root: an unreadable root simply matches nothing.
      }
    })
  }
  for (const root of [...readRoots, ...writeRoots]) resolveRootLater(root)

  /**
   * Widen the fence with one directory discovered from trusted host state (for
   * example a Session working directory). Modules may only add roots they
   * obtained from a host service, never from request input.
   * @param {'read' | 'write'} kind
   * @param {string} root
   */
  function addRoot(kind, root) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw forbidden('根目录必须是绝对路径')
    const list = kind === 'write' ? writeRoots : readRoots
    if (!list.includes(root)) {
      list.push(root)
      resolveRootLater(root)
    }
  }

  /**
   * @param {readonly string[]} roots
   * @param {string} target already resolved
   * @returns {string | undefined} the root that contains it
   */
  function matchingRoot(roots, target) {
    for (const root of roots) {
      const real = realRoots.get(root) ?? root
      const inside = isInside(real, target) || isInside(root, target)
      if (inside && path.resolve(real) !== path.resolve(target) && path.resolve(root) !== path.resolve(target)) return root
    }
    return undefined
  }

  async function resolveRead(candidate, resolveOptions = {}) {
    if (typeof candidate !== 'string' || candidate.length === 0) throw forbidden('路径为空')
    if (candidate.includes('\0')) throw forbidden('路径包含非法字符')
    const absolute = path.isAbsolute(candidate) ? candidate : path.resolve(resolveOptions.cwd ?? process.cwd(), candidate)
    await rootsReady
    const resolved = await realpathLenient(absolute)
    const deniedRead = deny(resolved)
    if (deniedRead !== null) throw forbidden(deniedRead)
    const root = matchingRoot(readRoots, resolved)
    if (root === undefined) throw forbidden('路径不在允许范围内')
    return { absolute: resolved, root }
  }

  /**
   * Writes only reach a file that was discovered and allow-listed. The caller
   * owns the allow-list (module A builds it from the instruction-file chain).
   * @param {string} candidate
   * @param {ReadonlySet<string>} allowList
   * @returns {Promise<string>} the resolved absolute path
   */
  async function resolveWrite(candidate, allowList) {
    if (typeof candidate !== 'string' || candidate.length === 0) throw forbidden('路径为空')
    const absolute = path.isAbsolute(candidate) ? candidate : path.resolve(process.cwd(), candidate)
    await rootsReady
    const resolved = await realpathLenient(absolute)
    if (!allowList.has(resolved)) throw forbidden('该文件不在允许写入的清单内')
    const deniedWrite = deny(resolved)
    if (deniedWrite !== null) throw forbidden(deniedWrite)
    if (matchingRoot(writeRoots, resolved) === undefined) throw forbidden('路径不在允许写入的根内')
    return resolved
  }

  async function assertInsideWriteRoots(absolute) {
    await rootsReady
    const resolved = await realpathLenient(absolute)
    if (matchingRoot(writeRoots, resolved) === undefined) throw forbidden('路径不在允许写入的根内')
    return resolved
  }

  return {
    resolveRead,
    resolveWrite,
    assertInsideWriteRoots,
    addRoot,
    describeRoots: () => ({ read: [...readRoots], write: [...writeRoots] }),
  }
}
