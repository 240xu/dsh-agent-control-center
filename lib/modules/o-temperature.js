/**
 * Temperature override — one switch and one sampling temperature applied to
 * every model request of every agent.
 *
 * The value lives in the plugin's own settings document (`state.json`), not in
 * the Cordis row config, so the Models page card can turn it on/off live. The
 * host hook sits on the `agent/request` waterfall: enabled → returns the call
 * config with `temperature` set; disabled → leaves the proposal untouched
 * except for removing a `temperature` this module itself applied (tracked in
 * memory), so turning the switch off restores the provider default without
 * touching any temperature another source proposes.
 *
 * Both `dsh-llm-deepseek` and `dsh-llm-pi-ai` forward `options.temperature` to
 * their provider request. Models or endpoints that reject the field surface that
 * provider error; the switch turns the override back off.
 *
 * @module dsh-agent-control-center/modules/temperature
 */
import { badRequest } from '../core/errors.js'

/** Module id, also the prefix of every method name. */
const MODULE_ID = 'temperature'
/** Navigation order: after instruction (40), before usage (50). */
const MODULE_ORDER = 45
/** Allowed range and granularity of the override. */
export const TEMPERATURE_MIN = 0
export const TEMPERATURE_MAX = 2
export const TEMPERATURE_STEP = 0.05
/** Quick levels offered by the Models page card. */
export const TEMPERATURE_PRESETS = Object.freeze([0, 0.2, 0.5, 0.7, 1.0])
/** Value used until the user picks one. */
export const TEMPERATURE_DEFAULT = 0.7
const CACHE_TTL_MS = 2000

/** @param {unknown} value @returns {boolean} */
function validValue(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  if (value < TEMPERATURE_MIN || value > TEMPERATURE_MAX) return false
  return Math.abs(value * 20 - Math.round(value * 20)) < 1e-9
}

/** @param {Record<string, unknown> | null | undefined} state @returns {{ enabled: boolean, value: number }} */
function settingsOf(state) {
  const settings = state !== null && typeof state === 'object' && state.settings !== null && typeof state.settings === 'object'
    ? /** @type {Record<string, unknown>} */ (state.settings)
    : {}
  const value = validValue(settings.temperature) ? /** @type {number} */ (settings.temperature) : TEMPERATURE_DEFAULT
  return { enabled: settings.temperatureEnabled === true, value }
}

/**
 * @param {Record<string, any>} core
 */
export default function createModule(core) {
  const { storage, log } = core
  /** @type {{ at: number, value: { enabled: boolean, value: number } } | null} */
  let cache = null
  /** Values this process wrote into request configs; only those are stripped on off. */
  const appliedValues = new Set()

  /** @returns {Promise<{ enabled: boolean, value: number }>} */
  async function current() {
    if (cache !== null && Date.now() - cache.at < CACHE_TTL_MS) return cache.value
    try {
      const state = await storage.readState()
      cache = { at: Date.now(), value: settingsOf(state) }
    } catch (error) {
      log.warn(`读取 temperature 设置失败，沿用当前值：${String(error?.message ?? error)}`)
      // Retry only after the TTL: an unreadable state file must not turn every
      // model request into another read attempt and another warning line.
      cache = cache === null
        ? { at: Date.now(), value: { enabled: false, value: TEMPERATURE_DEFAULT } }
        : { at: Date.now(), value: cache.value }
    }
    return cache.value
  }

  /** @returns {Promise<{ enabled: boolean, value: number, min: number, max: number, step: number, presets: readonly number[] }>} */
  async function get() {
    const { enabled, value } = await current()
    return { enabled, value, min: TEMPERATURE_MIN, max: TEMPERATURE_MAX, step: TEMPERATURE_STEP, presets: [...TEMPERATURE_PRESETS] }
  }

  /**
   * @param {unknown} params
   * @returns {Promise<{ enabled: boolean, value: number }>}
   */
  async function set(params) {
    const record = params !== null && typeof params === 'object' ? /** @type {Record<string, unknown>} */ (params) : {}
    if (typeof record.enabled !== 'boolean') throw badRequest('temperature.set: enabled 必须是布尔值')
    if (!validValue(record.value)) {
      throw badRequest(`temperature.set: value 必须是 ${TEMPERATURE_MIN}–${TEMPERATURE_MAX} 之间、步进 ${TEMPERATURE_STEP} 的数字`)
    }
    const next = { enabled: record.enabled, value: /** @type {number} */ (record.value) }
    await storage.updateState((state) => {
      const settings = state !== null && typeof state === 'object' && state.settings !== null && typeof state.settings === 'object'
        ? /** @type {Record<string, unknown>} */ (state.settings)
        : {}
      return { ...state, settings: { ...settings, temperatureEnabled: next.enabled, temperature: next.value } }
    })
    cache = { at: Date.now(), value: next }
    await storage.audit({ op: 'temperature.set', target: 'settings', result: 'ok', detail: `enabled=${String(next.enabled)} value=${String(next.value)}` }).catch(() => {})
    return next
  }

  return {
    id: MODULE_ID,
    title: 'nav.temperature',
    order: MODULE_ORDER,
    requires: [],
    async init() {
      // The host-hook is optional in test contexts that have no event bus.
      if (typeof core.ctx?.on !== 'function') return
      core.ctx.on('agent/request', async ({ signal }, next) => {
        const callConfig = await next()
        if (signal !== undefined && signal.aborted) return callConfig
        const { enabled, value } = await current()
        if (!enabled) {
          if (!Object.hasOwn(callConfig, 'temperature')) return callConfig
          // Only remove a value this module applied (or the configured value a
          // reloaded process needs to clean up); never stomp another source.
          if (callConfig.temperature !== value && !appliedValues.has(callConfig.temperature)) return callConfig
          const { temperature: _drop, ...rest } = callConfig
          return rest
        }
        appliedValues.add(value)
        return { ...callConfig, temperature: value }
      }, { global: true })
    },
    probe: () => ({ state: 'FULL', detail: '' }),
    methods: {
      /** Compact current state for health summaries. */
      'temperature.summary': async () => {
        const { enabled, value } = await current()
        return { available: true, enabled, value }
      },
      /** Full UI view: current state plus the allowed range and quick levels. */
      'temperature.get': () => get(),
      /** Validate, persist and activate one switch + value pair. */
      'temperature.set': (params) => set(params),
    },
  }
}
