/**
 * Small, dependency-free helpers shared by every Host module.
 * @module dsh-agent-control-center/core/util
 */
import { createHash } from 'node:crypto'
import { badRequest } from './errors.js'

/** @param {string | Uint8Array} data @returns {string} */
export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** @returns {string} */
export function nowIso() {
  return new Date().toISOString()
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reject prototype-pollution keys and non-object params.
 * @param {unknown} params @returns {Record<string, unknown>}
 */
export function paramsObject(params) {
  if (params === undefined || params === null) return {}
  if (!isPlainObject(params)) throw badRequest('params 必须是对象')
  const copy = Object.create(null)
  for (const [key, value] of Object.entries(params)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw badRequest(`非法参数名：${key}`)
    }
    copy[key] = value
  }
  return copy
}

/**
 * @param {Record<string, unknown>} params
 * @param {string} key
 * @param {{ max?: number, fallback?: string, required?: boolean }} [options]
 * @returns {string}
 */
export function strParam(params, key, options = {}) {
  const value = params[key]
  if (value === undefined || value === null) {
    if (options.required === false) return options.fallback ?? ''
    throw badRequest(`缺少参数：${key}`)
  }
  if (typeof value !== 'string') throw badRequest(`参数 ${key} 必须是字符串`)
  const max = options.max ?? 4096
  if (value.length > max) throw badRequest(`参数 ${key} 超长（>${max}）`)
  return value
}

/**
 * @param {Record<string, unknown>} params
 * @param {string} key
 * @param {{ min?: number, max?: number, fallback?: number }} [options]
 * @returns {number}
 */
export function numParam(params, key, options = {}) {
  const value = params[key]
  if (value === undefined || value === null) {
    if (options.fallback !== undefined) return options.fallback
    throw badRequest(`缺少参数：${key}`)
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw badRequest(`参数 ${key} 必须是数字`)
  const min = options.min ?? Number.NEGATIVE_INFINITY
  const max = options.max ?? Number.POSITIVE_INFINITY
  if (value < min || value > max) throw badRequest(`参数 ${key} 超出范围 [${min}, ${max}]`)
  return value
}

/** @param {Record<string, unknown>} params @param {string} key @param {boolean} [fallback] @returns {boolean} */
export function boolParam(params, key, fallback = false) {
  const value = params[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw badRequest(`参数 ${key} 必须是布尔值`)
  return value
}

/**
 * @param {Record<string, unknown>} params
 * @param {string} key
 * @param {{ max?: number, fallback?: readonly string[] }} [options]
 * @returns {readonly string[]}
 */
export function strListParam(params, key, options = {}) {
  const value = params[key]
  if (value === undefined || value === null) return options.fallback ?? []
  if (!Array.isArray(value)) throw badRequest(`参数 ${key} 必须是字符串数组`)
  const max = options.max ?? 500
  if (value.length > max) throw badRequest(`参数 ${key} 元素过多（>${max}）`)
  const out = []
  for (const item of value) {
    if (typeof item !== 'string') throw badRequest(`参数 ${key} 只能包含字符串`)
    if (item.length > 512) throw badRequest(`参数 ${key} 含超长元素`)
    out.push(item)
  }
  return out
}

/**
 * A local calendar day key. Round-trips through the calendar so `2026-02-30`
 * and `9999-99-99` are rejected instead of creating a bucket that never prunes.
 * @param {string} key
 * @returns {boolean}
 */
export function isLocalDayKey(key) {
  if (typeof key !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return false
  const [year, month, day] = key.split('-').map(Number)
  if (year < 1970 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false
  const date = new Date(year, month - 1, day)
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
}

/** @param {Date} [date] @returns {string} `YYYY-MM-DD` in the host's local timezone. */
export function localDayKey(date = new Date()) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/** @param {number} count @returns {Date} */
export function daysAgo(count) {
  const date = new Date()
  date.setDate(date.getDate() - count)
  return date
}

/** @param {number} value @returns {number} */
export function nonNegativeInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0
  return Math.trunc(value)
}

/**
 * @template T
 * @param {readonly T[]} items
 * @param {number} limit
 * @returns {{ items: T[], truncated: boolean, total: number }}
 */
export function capList(items, limit) {
  const total = items.length
  return { items: items.slice(0, limit), truncated: total > limit, total }
}

/**
 * Mask likely credentials in a short diagnostic string. Never logs file
 * contents or session bodies — this only guards accidental token shapes.
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
export function redact(text, max = 200) {
  return String(text ?? '')
    .replace(/\b(sk|pk|ghp|gho|npm|ghs|glpat|hf)[_-][A-Za-z0-9_-]{8,}/g, '[redacted]')
    // Vendor keys with a hyphen separator (DeepSeek `sk-...`, Stripe-style
    // prefixes) are the common case; the underscore form above cannot match.
    .replace(/\b(sk|pk)-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[redacted]')
    .slice(0, max)
}

/** @param {unknown} value @param {string} fallback @returns {string} */
export function safeString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

/** @param {number} bytes @returns {string} */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}
