/**
 * Tool registry reads across host API generations.
 *
 * DSH 0.2.2 exposed `definitions(scope)` and `schemas(scope)`; 0.2.3 replaced
 * them with `get(name, scope)` / `getAll(scope)` and dropped the schema
 * projection from the public surface. Modules read through this adapter so a
 * renamed host API degrades one diagnostic, never a whole module.
 *
 * @module dsh-agent-control-center/core/tools-view
 */

/**
 * @param {any} tools host `tools` service (already checked for existence)
 * @returns {'getAll' | 'definitions' | null} the family this host speaks
 */
export function toolsApiKind(tools) {
  if (typeof tools?.getAll === 'function') return 'getAll'
  if (typeof tools?.definitions === 'function') return 'definitions'
  return null
}

/**
 * Read one registry view: the unscoped view when `scope` is omitted, otherwise
 * the view that scope sees.
 *
 * @param {any} tools host `tools` service
 * @param {unknown} [scope] Agent object or preset scope key
 * @returns {{ ok: boolean, definitions: readonly unknown[], detail?: string }}
 */
export function readDefinitions(tools, scope) {
  if (toolsApiKind(tools) === 'getAll') {
    const definitions = scope === undefined ? tools.getAll() : tools.getAll(scope)
    return { ok: true, definitions: Array.isArray(definitions) ? definitions : [] }
  }
  if (toolsApiKind(tools) === 'definitions') {
    const definitions = scope === undefined ? tools.definitions() : tools.definitions(scope)
    return { ok: true, definitions: Array.isArray(definitions) ? definitions : [] }
  }
  return { ok: false, definitions: [], detail: '宿主 tools 服务既没有 getAll() 也没有 definitions()' }
}

/**
 * Project the model-facing schema list, when the host still exposes it.
 *
 * @param {any} tools host `tools` service
 * @returns {{ available: boolean, count: number | null, reason: string | null }}
 */
export function readSchemaProjection(tools) {
  if (typeof tools?.schemas !== 'function') {
    return {
      available: false,
      count: null,
      reason: '宿主 tools 服务没有 schemas()（0.2.3 起该投影不再公开），无法核对模型面投影',
    }
  }
  try {
    const schemas = tools.schemas()
    return { available: true, count: Array.isArray(schemas) ? schemas.length : null, reason: null }
  } catch (error) {
    return { available: false, count: null, reason: String(/** @type {any} */ (error)?.message ?? error).slice(0, 200) }
  }
}

/**
 * Whether one name is executable for a scope. The host expresses `when`-gated
 * tools as a `get()`/`executable()` miss; without either method the answer is
 * unknown rather than assumed.
 *
 * @param {any} tools host `tools` service
 * @param {string} name tool name
 * @param {unknown} [scope] Agent object or preset scope key
 * @returns {boolean | null} true = executable, false = registered but gated, null = unknown
 */
export function isExecutable(tools, name, scope) {
  if (typeof tools?.executable === 'function') {
    try {
      return tools.executable(name, scope) !== undefined
    } catch {
      return null
    }
  }
  if (typeof tools?.get === 'function') {
    try {
      return (scope === undefined ? tools.get(name) : tools.get(name, scope)) !== undefined
    } catch {
      // `get()` throws for an ambiguous name; that is a registry conflict, not
      // a statement about execution.
      return null
    }
  }
  return null
}
