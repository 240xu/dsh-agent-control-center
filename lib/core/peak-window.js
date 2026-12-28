/* ---------------------------------------------------------------------------
 * DeepSeek peak/off-peak timing.
 *
 * The published rule (2026-12-02): peak hours are 01:00-04:00 and 06:00-10:00
 * UTC, Monday through Friday, excluding Chinese public holidays. Every other
 * hour is off-peak (weekends and holidays in full), and off-peak rates are half
 * the peak rates. Windows are expressed in UTC minutes and days so the DST-free
 * rule survives any local timezone; holidays are local calendar dates.
 * ------------------------------------------------------------------------- */

/** Days the default rule counts as weekday (1 = Monday … 7 = Sunday, UTC). */
const WEEKDAYS = Object.freeze([1, 2, 3, 4, 5])

/** Published peak windows in UTC minutes from midnight. */
export const DEFAULT_PEAK_WINDOWS = Object.freeze([
  Object.freeze({ days: WEEKDAYS, fromMinutes: 60, toMinutes: 240 }),
  Object.freeze({ days: WEEKDAYS, fromMinutes: 360, toMinutes: 600 }),
])

/** Fraction of the peak rate charged off-peak. */
export const DEFAULT_OFF_PEAK_RATIO = 0.5

/** @returns {number} UTC weekday of a timestamp, 1 = Monday … 7 = Sunday. */
function utcDay(atMs) {
  const day = new Date(atMs).getUTCDay()
  return day === 0 ? 7 : day
}

/** @returns {string} local calendar date (`YYYY-MM-DD`) of a timestamp. */
function localDate(atMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(atMs))
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return `${value.year}-${value.month}-${value.day}`
}

/** @returns {number} UTC midnight of the day containing `atMs`. */
function utcMidnight(atMs) {
  const date = new Date(atMs)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

/**
 * Absolute [start, end) intervals of one window for the UTC days around `atMs`.
 * @param {{ days: ReadonlyArray<number>, fromMinutes: number, toMinutes: number }} window
 * @param {number} atMs
 * @param {ReadonlySet<string>} holidays
 * @param {string} timeZone
 * @returns {Array<{ start: number, end: number, holiday: boolean }>}
 */
function intervals(window, atMs, holidays, timeZone) {
  const result = []
  const today = utcMidnight(atMs)
  for (let offset = -1; offset <= 9; offset += 1) {
    const midnight = today + offset * 86_400_000
    if (!window.days.includes(utcDay(midnight + window.fromMinutes * 60_000))) continue
    const start = midnight + window.fromMinutes * 60_000
    const end = midnight + window.toMinutes * 60_000
    const holiday = holidays.has(localDate(start + (end - start) / 2, timeZone))
    if (holiday) continue
    result.push({ start, end, holiday: false })
  }
  return result
}

/**
 * Peak state at one instant plus the next boundary. Boundaries are window
 * starts and ends; `nextChangeAt` is the first one after `atMs`.
 * @param {number} atMs
 * @param {{ windows?: ReadonlyArray<{ days: ReadonlyArray<number>, fromMinutes: number, toMinutes: number }>, holidays?: ReadonlyArray<string>, timeZone?: string, offPeakRatio?: number }} [options]
 * @returns {{ state: 'peak' | 'off-peak', reason: 'peak' | 'weekend' | 'holiday' | 'outside-window', nextChangeAt: string | null, offPeakRatio: number, windows: ReadonlyArray<object> }}
 */
export function peakState(atMs, options = {}) {
  const windows = Array.isArray(options.windows) && options.windows.length > 0 ? options.windows : DEFAULT_PEAK_WINDOWS
  const holidays = new Set(Array.isArray(options.holidays) ? options.holidays : [])
  const timeZone = typeof options.timeZone === 'string' && options.timeZone.length > 0 ? options.timeZone : 'Asia/Shanghai'
  const offPeakRatio = typeof options.offPeakRatio === 'number' ? options.offPeakRatio : DEFAULT_OFF_PEAK_RATIO
  const all = []
  for (const window of windows) all.push(...intervals(window, atMs, holidays, timeZone))
  const current = all.find((interval) => atMs >= interval.start && atMs < interval.end) ?? null
  const boundaries = []
  for (const interval of all) {
    if (interval.start > atMs) boundaries.push(interval.start)
    if (interval.end > atMs) boundaries.push(interval.end)
  }
  const next = boundaries.length === 0 ? null : Math.min(...boundaries)
  let reason
  if (current !== null) reason = 'peak'
  else if (holidays.has(localDate(atMs, timeZone))) reason = 'holiday'
  else if (!windows.some((window) => window.days.includes(utcDay(atMs)))) reason = 'weekend'
  else reason = 'outside-window'
  return {
    state: current === null ? 'off-peak' : 'peak',
    reason,
    nextChangeAt: next === null ? null : new Date(next).toISOString(),
    offPeakRatio,
    windows,
  }
}

/**
 * Validate a configured peak-window list. Returns null when the value is not an
 * array at all so the caller can apply its default; throws on a malformed entry.
 * @param {unknown} value
 * @returns {Array<{ days: number[], fromMinutes: number, toMinutes: number }> | null}
 */
export function normalisePeakWindows(value) {
  if (value === undefined) return null
  if (!Array.isArray(value)) throw new Error('agent-control-center: config.usagePeakWindows must be an array')
  // An empty list means "unset": the caller applies the published default rule.
  if (value.length === 0) return null
  if (value.length > 12) throw new Error('agent-control-center: config.usagePeakWindows accepts at most 12 entries')
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`agent-control-center: config.usagePeakWindows[${index}] must be an object`)
    }
    const days = entry.days
    if (!Array.isArray(days) || days.length === 0 || days.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) {
      throw new Error(`agent-control-center: config.usagePeakWindows[${index}].days must list weekday numbers 1-7`)
    }
    const fromMinutes = Number(entry.fromMinutes)
    const toMinutes = Number(entry.toMinutes)
    for (const [name, value2] of [['fromMinutes', fromMinutes], ['toMinutes', toMinutes]]) {
      if (!Number.isInteger(value2) || value2 < 0 || value2 > 1440) {
        throw new Error(`agent-control-center: config.usagePeakWindows[${index}].${name} must be minutes in [0, 1440]`)
      }
    }
    if (fromMinutes >= toMinutes) throw new Error(`agent-control-center: config.usagePeakWindows[${index}] must end after it starts`)
    return { days: [...new Set(days)].sort((a, b) => a - b), fromMinutes, toMinutes }
  })
}

/**
 * Validate configured holiday dates (`YYYY-MM-DD`, local calendar).
 * @param {unknown} value
 * @returns {string[]}
 */
export function normaliseHolidays(value) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('agent-control-center: config.usagePeakHolidays must be an array of YYYY-MM-DD')
  if (value.length > 366) throw new Error('agent-control-center: config.usagePeakHolidays accepts at most 366 dates')
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(entry)) {
      throw new Error(`agent-control-center: config.usagePeakHolidays[${index}] must be YYYY-MM-DD`)
    }
    return entry
  })
}
