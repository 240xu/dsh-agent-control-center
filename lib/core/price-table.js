/* ---------------------------------------------------------------------------
 * Price resolution for the usage ledger.
 *
 * Three sources, most specific first: the operator's `config.usagePrices`
 * entries, an optional local LiteLLM `model_prices_and_context_window.json`,
 * and the vendor's published DeepSeek rates. Built-in prices are the published
 * per-million rates of one dated pricing page, so the panel can label a cost as
 * "built-in" instead of presenting it as operator configuration.
 * ------------------------------------------------------------------------- */

import { open, stat } from 'node:fs/promises'

/** Date the built-in DeepSeek rates were read from the pricing page. */
export const DEEPSEEK_PRICE_AS_OF = '2026-12-02'
/** A price table larger than this is truncated: the panel needs coverage, not a mirror. */
const MAX_TABLE_ENTRIES = 400

/**
 * DeepSeek's published peak rates in USD per million tokens. Off-peak is half of
 * peak (see {@link ./peak-window.js}), so one price entry plus the ratio is
 * enough: the ledger is day-keyed and cannot split a day into peak and off-peak.
 * @returns {ReadonlyArray<{ model: string, currency: string, input: number, output: number, cacheRead: number, offPeakRatio: number }>}
 */
export function deepseekBuiltinPrices() {
  return [
    { model: 'deepseek-flash', currency: 'USD', input: 0.3, output: 1.2, cacheRead: 0.006, offPeakRatio: 0.5 },
    { model: 'deepseek-v4-pro', currency: 'USD', input: 1.32, output: 3.96, cacheRead: 0.044, offPeakRatio: 0.5 },
  ]
}

/**
 * Normalize a model id for family matching: vendor prefixes such as
 * `deepseek/` are dropped and everything is lower-cased, because relays and
 * gateways report the same model under several spellings
 * (`deepseek-v4.1-flash`, `deepseek/deepseek-v4.1-flash`, `deepseek-v4-flash`).
 * @param {unknown} model
 * @returns {string}
 */
export function normalizeModelId(model) {
  return String(model ?? '')
    .trim()
    .toLowerCase()
    .replace(/^.*\//, '')
}

/**
 * The published DeepSeek price for a model id, matched by family rather than by
 * exact name. The pricing page bills every Flash variant (`deepseek-flash`,
 * legacy `deepseek-v4-flash`, and the `-eco` routing alias) at the Flash rate,
 * and every Pro variant at the Pro rate, so an exact-name table would report
 * most real traffic as unpriced.
 * @param {unknown} model
 * @returns {{ model: string, currency: string, input: number, output: number, cacheRead: number } | null}
 */
export function builtinPriceFor(model) {
  const id = normalizeModelId(model)
  if (!id.includes('deepseek')) return null
  const rates = deepseekBuiltinPrices()
  if (/pro/.test(id)) return { ...rates[1] }
  if (/flash/.test(id)) return { ...rates[0] }
  return null
}

/** @type {{ path: string, mtimeMs: number, entries: ReadonlyArray<object> } | null} */
const MAX_TABLE_BYTES = 20 * 1024 * 1024
const FAILURE_CACHE_TTL_MS = 30_000
const TABLE_CACHE_MAX_KEYS = 4
/** @type {Map<string, { expiresAt: number, result: { available: boolean, path: string | null, entries: ReadonlyArray<object>, reason: string | null } }>} */
const tableCache = new Map()

/**
 * Convert one LiteLLM row into a per-million price entry, or null when the row
 * cannot price both input and output.
 * @param {Record<string, unknown>} row
 * @returns {{ model: string, currency: string, input: number, output: number, cacheRead?: number, cacheWrite?: number } | null}
 */
function entryFromLitellmRow(row) {
  // null 是"没有这个价格"，不是"免费"；Number(null) === 0 会把 null 变成 0。
  const inputRaw = row.input_cost_per_token
  const outputRaw = row.output_cost_per_token
  if (inputRaw === null || inputRaw === undefined || outputRaw === null || outputRaw === undefined) return null
  const input = Number(inputRaw)
  const output = Number(outputRaw)
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null
  const perMillion = (value, fallback) => {
    if (value === null || value === undefined) return fallback
    const amount = Number(value)
    return Number.isFinite(amount) && amount >= 0 ? amount * 1_000_000 : fallback
  }
  const entry = {
    model: '',
    currency: 'USD',
    input: Math.round(perMillion(input, 0) * 1e6) / 1e6,
    output: Math.round(perMillion(output, 0) * 1e6) / 1e6,
  }
  const cacheReadRaw = row.cache_read_input_token_cost
  const cacheWriteRaw = row.cache_creation_input_token_cost
  const cacheRead = cacheReadRaw === null || cacheReadRaw === undefined ? NaN : Number(cacheReadRaw)
  const cacheWrite = cacheWriteRaw === null || cacheWriteRaw === undefined ? NaN : Number(cacheWriteRaw)
  if (Number.isFinite(cacheRead) && cacheRead >= 0) entry.cacheRead = Math.round(cacheRead * 1_000_000 * 1e6) / 1e6
  if (Number.isFinite(cacheWrite) && cacheWrite >= 0) entry.cacheWrite = Math.round(cacheWrite * 1_000_000 * 1e6) / 1e6
  return entry
}

/**
 * Load a local LiteLLM price table. A missing or malformed file is a normal
 * condition, not a failure: the caller falls back to the next source and the
 * panel states which source it used.
 * @param {unknown} pathValue configured path (may be empty)
 * @returns {Promise<{ available: boolean, path: string | null, entries: ReadonlyArray<object>, reason: string | null }>}
 */
export async function loadPriceTable(pathValue) {
  const path = typeof pathValue === 'string' ? pathValue.trim() : ''
  if (path.length === 0) return { available: false, path: null, entries: [], reason: '未配置价格表路径' }
  if (path.startsWith('/proc/') || path.startsWith('/sys/') || path.startsWith('/dev/')) {
    return { available: false, path, entries: [], reason: '价格表路径不允许指向 /proc、/sys 或 /dev' }
  }

  function remember(cacheKey, result) {
    tableCache.delete(cacheKey)
    tableCache.set(cacheKey, { expiresAt: Date.now() + FAILURE_CACHE_TTL_MS, result })
    while (tableCache.size > TABLE_CACHE_MAX_KEYS) tableCache.delete(tableCache.keys().next().value)
    return result
  }

  let info
  try {
    info = await stat(path)
  } catch (error) {
    const cacheKeyMiss = `missing:${path}`
    const hitMiss = tableCache.get(cacheKeyMiss)
    if (hitMiss !== undefined && hitMiss.expiresAt > Date.now()) return hitMiss.result
    const code = typeof error?.code === 'string' ? error.code : ''
    const result = { available: false, path, entries: [], reason: code === 'ENOENT' ? '价格表文件不存在' : `无法读取价格表（${code || 'stat 失败'}）` }
    remember(cacheKeyMiss, result)
    return result
  }
  const cacheKey = `${path}:${info.mtimeMs}:${info.size}`
  const cached = tableCache.get(cacheKey)
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.result
  if (!info.isFile()) return { available: false, path, entries: [], reason: '价格表路径不是文件' }
  if (info.size > MAX_TABLE_BYTES) {
    return remember(cacheKey, { available: false, path, entries: [], reason: `价格表超过 ${Math.round(MAX_TABLE_BYTES / 1024 / 1024)} MiB 上限` })
  }

  let text
  try {
    const handle = await open(path, 'r')
    try {
      const fdStat = await handle.stat()
      if (!fdStat.isFile() || fdStat.size > MAX_TABLE_BYTES) {
        return remember(cacheKey, { available: false, path, entries: [], reason: '价格表不是普通文件或超过大小上限' })
      }
      // Loop until EOF to handle short reads on network filesystems; stop above the cap.
      const chunks = []
      let totalBytes = 0
      let position = 0
      for (;;) {
        const want = Math.min(1024 * 1024, MAX_TABLE_BYTES + 1 - totalBytes)
        if (want <= 0) {
          return remember(cacheKey, { available: false, path, entries: [], reason: '价格表超过大小上限' })
        }
        const chunk = Buffer.allocUnsafe(want)
        const res = await handle.read(chunk, 0, want, position)
        if (res.bytesRead <= 0) break
        chunks.push(res.bytesRead === want ? chunk : chunk.subarray(0, res.bytesRead))
        totalBytes += res.bytesRead
        position += res.bytesRead
        if (totalBytes > MAX_TABLE_BYTES) {
          return remember(cacheKey, { available: false, path, entries: [], reason: '价格表超过大小上限' })
        }
      }
      text = Buffer.concat(chunks, totalBytes).toString('utf8')
    } finally {
      await handle.close().catch(() => {})
    }
  } catch {
    return remember(cacheKey, { available: false, path, entries: [], reason: '无法读取价格表内容' })
  }

  let doc
  try {
    doc = JSON.parse(text)
  } catch {
    return remember(cacheKey, { available: false, path, entries: [], reason: '价格表不是合法 JSON' })
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return remember(cacheKey, { available: false, path, entries: [], reason: '价格表顶层必须是对象' })
  }
  const entries = []
  for (const [model, row] of Object.entries(doc)) {
    if (model.startsWith('sample_spec')) continue
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const entry = entryFromLitellmRow(/** @type {Record<string, unknown>} */ (row))
    if (entry === null) continue
    entry.model = model
    entries.push(entry)
    if (entries.length >= MAX_TABLE_ENTRIES) break
  }
  const result = {
    available: entries.length > 0,
    path,
    entries,
    reason: entries.length > 0 ? null : '价格表里没有可用的 model 价格',
  }
  tableCache.set(cacheKey, { expiresAt: Date.now() + 5 * 60_000, result })
  return result
}

/** @param {{ provider?: string, model: string }} entry */
function priceKey(entry) {
  return `${String(entry.provider ?? '')}|${String(entry.model)}`
}

const OVERRIDE_CURRENCIES = new Set(['USD', 'CNY', 'EUR'])
const OVERRIDE_FIELDS = new Set(['provider', 'model', 'currency', 'input', 'output', 'cacheRead', 'cacheWrite', 'offPeak', 'offPeakRatio'])
const OVERRIDE_MAX_PRICE = 100_000
const OVERRIDE_MAX_ENTRIES = 100

/**
 * Validate and canonicalise the plugin-owned price overrides edited from the
 * Usage page. Same units and fields as `config.usagePrices` (per million tokens).
 * @param {unknown} raw
 * @returns {Array<Record<string, any>>}
 */
export function normalizePriceOverrides(raw) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('价格覆盖必须是数组')
  if (raw.length > OVERRIDE_MAX_ENTRIES) throw new Error(`价格覆盖最多 ${OVERRIDE_MAX_ENTRIES} 条`)
  const seen = new Set()
  return raw.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`第 ${index + 1} 条价格覆盖必须是对象`)
    for (const key of Object.keys(entry)) {
      if (!OVERRIDE_FIELDS.has(key)) throw new Error(`第 ${index + 1} 条价格覆盖含未知字段：${key}`)
    }
    const model = typeof entry.model === 'string' ? entry.model.trim() : ''
    if (model.length === 0 || model.length > 200) throw new Error(`第 ${index + 1} 条价格覆盖缺少合法 model`)
    let provider
    if (entry.provider !== undefined && entry.provider !== null) {
      if (typeof entry.provider !== 'string' || entry.provider.trim().length === 0 || entry.provider.trim().length > 120) {
        throw new Error(`第 ${index + 1} 条价格覆盖的 provider 不合法`)
      }
      provider = entry.provider.trim()
    }
    const currency = entry.currency === undefined || entry.currency === null ? 'USD' : String(entry.currency)
    if (!OVERRIDE_CURRENCIES.has(currency)) throw new Error(`第 ${index + 1} 条价格覆盖的 currency 必须是 USD / CNY / EUR`)
    const amount = (field) => {
      const value = entry[field]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > OVERRIDE_MAX_PRICE) {
        throw new Error(`第 ${index + 1} 条价格覆盖的 ${field} 必须是 0–${OVERRIDE_MAX_PRICE} 的数字`)
      }
      return value
    }
    const input = amount('input')
    const output = amount('output')
    const canonical = {
      model,
      ...(provider === undefined ? {} : { provider }),
      currency,
      input,
      output,
      cacheRead: entry.cacheRead === undefined ? input : amount('cacheRead'),
      cacheWrite: entry.cacheWrite === undefined ? input : amount('cacheWrite'),
    }
    if (entry.offPeak !== undefined) {
      if (typeof entry.offPeak !== 'boolean') throw new Error(`第 ${index + 1} 条价格覆盖的 offPeak 必须是布尔值`)
      canonical.offPeak = entry.offPeak
    }
    if (entry.offPeakRatio !== undefined) {
      if (typeof entry.offPeakRatio !== 'number' || !Number.isFinite(entry.offPeakRatio) || !(entry.offPeakRatio > 0) || !(entry.offPeakRatio <= 1)) {
        throw new Error(`第 ${index + 1} 条价格覆盖的 offPeakRatio 必须在 (0, 1] 内`)
      }
      canonical.offPeakRatio = entry.offPeakRatio
    }
    const key = `${provider ?? ''}|${model}`
    if (seen.has(key)) throw new Error(`价格覆盖重复（同一供应商+模型只允许一条，如需换币种请编辑原条目）：${key}`)
    seen.add(key)
    return canonical
  })
}

/**
 * Merge the price sources into one list. A later source never overrides an
 * earlier one, so configuration beats plugin overrides, overrides beat a
 * downloaded table, and the table beats the dated built-in list.
 * @param {{ configured?: ReadonlyArray<object>, overrides?: ReadonlyArray<object>, table?: { available: boolean, path: string | null, entries: ReadonlyArray<object>, reason: string | null }, builtin?: boolean }} input
 * @returns {{
 *   prices: ReadonlyArray<object>,
 *   counts: { configured: number, overrides: number, table: number, builtin: number },
 *   source: 'config' | 'override' | 'table' | 'builtin' | 'mixed' | 'none',
 *   tablePath: string | null,
 *   tableReason: string | null,
 *   builtinAsOf: string,
 * }}
 */
export function resolvePrices(input = {}) {
  const configured = Array.isArray(input.configured) ? input.configured : []
  const overrides = Array.isArray(input.overrides) ? input.overrides : []
  const table = input.table ?? { available: false, path: null, entries: [], reason: null }
  const builtin = input.builtin === true
  const picked = []
  const seen = new Set()
  const counts = { configured: 0, overrides: 0, table: 0, builtin: 0 }
  const add = (entry, kind) => {
    const key = priceKey(/** @type {{ provider?: string, model: string }} */ (entry))
    if (seen.has(key)) return
    seen.add(key)
    picked.push({ ...entry, origin: kind })
    counts[kind] += 1
  }
  for (const entry of configured) add(entry, 'configured')
  for (const entry of overrides) add(entry, 'overrides')
  for (const entry of table.entries) add(entry, 'table')
  if (builtin) for (const entry of deepseekBuiltinPrices()) add(entry, 'builtin')
  const used = Object.values(counts).filter((count) => count > 0).length
  const source = used === 0 ? 'none' : used > 1 ? 'mixed' : counts.configured > 0 ? 'config' : counts.overrides > 0 ? 'override' : counts.table > 0 ? 'table' : 'builtin'
  return {
    prices: picked,
    counts,
    source,
    tablePath: table.path ?? null,
    tableReason: table.reason ?? null,
    builtinAsOf: DEEPSEEK_PRICE_AS_OF,
  }
}
