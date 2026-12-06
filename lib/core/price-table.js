/* ---------------------------------------------------------------------------
 * Price resolution for the usage ledger.
 *
 * Three sources, most specific first: the operator's `config.usagePrices`
 * entries, an optional local LiteLLM `model_prices_and_context_window.json`,
 * and the vendor's published DeepSeek rates. Built-in prices are the published
 * per-million rates of one dated pricing page, so the panel can label a cost as
 * "built-in" instead of presenting it as operator configuration.
 * ------------------------------------------------------------------------- */

import { readFile, stat } from 'node:fs/promises'

/** Date the built-in DeepSeek rates were read from the pricing page. */
export const DEEPSEEK_PRICE_AS_OF = '2026-12-02'
/** Pricing page the built-in DeepSeek rates come from. */
export const DEEPSEEK_PRICE_SOURCE = 'https://api-docs.deepseek.com/quick_start/pricing/'
/** LiteLLM table name; the operator supplies the file, the plugin never downloads it. */
export const PRICE_TABLE_NAME = 'model_prices_and_context_window.json'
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
let tableCache = null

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
  let info
  try {
    info = await stat(path)
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    return { available: false, path, entries: [], reason: code === 'ENOENT' ? '价格表文件不存在' : `无法读取价格表（${code || 'stat 失败'}）` }
  }
  if (!info.isFile()) return { available: false, path, entries: [], reason: '价格表路径不是文件' }
  if (tableCache !== null && tableCache.path === path && tableCache.mtimeMs === info.mtimeMs) {
    return { available: true, path, entries: tableCache.entries, reason: null }
  }
  let doc
  try {
    doc = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return { available: false, path, entries: [], reason: '价格表不是合法 JSON' }
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { available: false, path, entries: [], reason: '价格表顶层必须是对象' }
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
  tableCache = { path, mtimeMs: info.mtimeMs, entries }
  return {
    available: entries.length > 0,
    path,
    entries,
    reason: entries.length > 0 ? null : '价格表里没有可用的 model 价格',
  }
}

/** @param {{ provider?: string, model: string }} entry */
function priceKey(entry) {
  return `${String(entry.provider ?? '')}|${String(entry.model)}`
}

/**
 * Merge the three price sources into one list. A later source never overrides an
 * earlier one, so configuration always beats a downloaded table and a table
 * always beats the dated built-in list.
 * @param {{ configured?: ReadonlyArray<object>, table?: { available: boolean, path: string | null, entries: ReadonlyArray<object>, reason: string | null }, builtin?: boolean }} input
 * @returns {{
 *   prices: ReadonlyArray<object>,
 *   counts: { configured: number, table: number, builtin: number },
 *   source: 'config' | 'table' | 'builtin' | 'mixed' | 'none',
 *   tablePath: string | null,
 *   tableReason: string | null,
 *   builtinAsOf: string,
 * }}
 */
export function resolvePrices(input = {}) {
  const configured = Array.isArray(input.configured) ? input.configured : []
  const table = input.table ?? { available: false, path: null, entries: [], reason: null }
  const builtin = input.builtin === true
  const picked = []
  const seen = new Set()
  const counts = { configured: 0, table: 0, builtin: 0 }
  const add = (entry, kind) => {
    const key = priceKey(/** @type {{ provider?: string, model: string }} */ (entry))
    if (seen.has(key)) return
    seen.add(key)
    picked.push(entry)
    counts[kind] += 1
  }
  for (const entry of configured) add(entry, 'configured')
  for (const entry of table.entries) add(entry, 'table')
  if (builtin) for (const entry of deepseekBuiltinPrices()) add(entry, 'builtin')
  const used = Object.values(counts).filter((count) => count > 0).length
  const source = used === 0 ? 'none' : used > 1 ? 'mixed' : counts.configured > 0 ? 'config' : counts.table > 0 ? 'table' : 'builtin'
  return {
    prices: picked,
    counts,
    source,
    tablePath: table.path ?? null,
    tableReason: table.reason ?? null,
    builtinAsOf: DEEPSEEK_PRICE_AS_OF,
  }
}
