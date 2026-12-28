/**
 * Timezone override — controls the IANA time zone written into the model's
 * `<system-reminder>` time-context block (`Time sampled ...` and `Browser time
 * zone for this request: ...`).
 *
 * Like temperature, user choices live in the plugin's own `state.json`
 * (`settings.timezoneEnabled` / `settings.timezone`) and take effect live on the
 * next model turn without a host restart. Until the user saves an override, the
 * profile config `timeContextTimeZone` is used, so existing deployments keep
 * their configured behaviour and can now see and change it in the UI.
 *
 * @module dsh-agent-control-center/modules/timezone
 */
import { badRequest } from '../core/errors.js'
import { canonicalZone, installTimeContextOverride } from '../core/time-context.js'

const MODULE_ID = 'timezone'
const MODULE_ORDER = 46
const CACHE_TTL_MS = 2000
export const TIMEZONE_PRESETS = Object.freeze([
  'Asia/Shanghai',
  'America/Los_Angeles',
  'UTC',
  'America/New_York',
  'Europe/London',
  'Asia/Tokyo',
  'Asia/Singapore',
])

export default function createModule(core) {
  const { storage, log, config } = core
  const configZone = typeof config?.timeContextTimeZone === 'string' ? config.timeContextTimeZone : ''
  /** @type {{ at: number, value: { enabled: boolean, value: string, source: 'config' | 'state' } } | null} */
  let cache = null

  function fromSettings(settings) {
    const hasOverride = settings !== null && typeof settings === 'object'
      && (typeof settings.timezone === 'string' || typeof settings.timezoneEnabled === 'boolean')
    if (hasOverride) {
      let zone = ''
      try {
        zone = canonicalZone(typeof settings.timezone === 'string' && settings.timezone.trim().length > 0 ? settings.timezone : (configZone || 'UTC'))
      } catch {
        zone = configZone || 'UTC'
      }
      return { enabled: settings.timezoneEnabled === true, value: zone, source: 'state' }
    }
    return { enabled: configZone !== '', value: configZone || '', source: 'config' }
  }

  async function current(force = false) {
    if (!force && cache !== null && Date.now() - cache.at < CACHE_TTL_MS) return cache.value
    try {
      const state = await storage.readState()
      const value = fromSettings(state?.settings ?? {})
      cache = { at: Date.now(), value }
    } catch (error) {
      log.warn(`读取时区设置失败，沿用当前值：${String(error?.message ?? error)}`)
      if (cache === null) cache = { at: Date.now(), value: { enabled: configZone !== '', value: configZone, source: 'config' } }
    }
    return cache.value
  }

  function viewOf(value) {
    let systemZone = ''
    try {
      systemZone = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
    } catch {
      systemZone = ''
    }
    return {
      available: true,
      enabled: value.enabled,
      value: value.value,
      source: value.source,
      configValue: configZone,
      systemZone,
      presets: [...TIMEZONE_PRESETS],
    }
  }

  async function set(params) {
    const record = params !== null && typeof params === 'object' ? params : {}
    if (record.reset === true) {
      await storage.updateState((state) => {
        const settings = state?.settings !== null && typeof state?.settings === 'object' ? { ...state.settings } : {}
        delete settings.timezoneEnabled
        delete settings.timezone
        return { ...state, settings }
      })
      const next = await current(true)
      await storage.audit({ op: 'timezone.set', target: 'settings', result: 'ok', detail: 'reset to profile config' }).catch(() => {})
      return viewOf(next)
    }
    if (typeof record.enabled !== 'boolean') throw badRequest('timezone.set: enabled 必须是布尔值')
    let zone
    try {
      zone = canonicalZone(record.value)
    } catch (error) {
      throw badRequest(`timezone.set: 无效的 IANA 时区（${String(error?.message ?? error)}）`)
    }
    const nextValue = { enabled: record.enabled, value: zone, source: 'state' }
    await storage.updateState((state) => {
      const settings = state?.settings !== null && typeof state?.settings === 'object' ? { ...state.settings } : {}
      return { ...state, settings: { ...settings, timezoneEnabled: nextValue.enabled, timezone: nextValue.value } }
    })
    // Update the live cache synchronously so the very next pre-step uses it.
    cache = { at: Date.now(), value: nextValue }
    await storage.audit({ op: 'timezone.set', target: 'settings', result: 'ok', detail: `enabled=${String(nextValue.enabled)} zone=${nextValue.value}` }).catch(() => {})
    return viewOf(nextValue)
  }

  return {
    id: MODULE_ID,
    title: 'nav.timezone',
    order: MODULE_ORDER,
    requires: [],
    async init() {
      // Warm initial snapshot so the synchronous pre-step listener has a value
      // on the very first turn.
      await current(true)
      if (typeof core.ctx?.on !== 'function') return
      const disposeOverride = installTimeContextOverride(core.ctx, () => {
        try {
          if (cache === null || Date.now() - cache.at >= CACHE_TTL_MS) void current(true)
          const active = cache?.value ?? { enabled: configZone !== '', value: configZone }
          return active.enabled && active.value ? active.value : null
        } catch {
          return null
        }
      })
      // Release both pre-step and agent/created listeners on fiber disposal or
      // hot reload so hooks never stack up across reloads.
      if (typeof core.ctx?.effect === 'function') {
        core.ctx.effect(() => disposeOverride, 'timezone override hook')
      } else if (typeof core.ctx?.on === 'function') {
        core.ctx.on('dispose', () => disposeOverride(), { global: true })
      }
    },
    probe: () => ({ state: 'FULL', detail: '' }),
    methods: {
      'timezone.summary': async () => {
        const value = await current()
        return { available: true, enabled: value.enabled, value: value.value, source: value.source }
      },
      'timezone.get': async () => viewOf(await current()),
      'timezone.set': (params) => set(params),
    },
  }
}
