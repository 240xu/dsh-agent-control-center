/**
 * Unified plugin preferences — read/update plugin `state.json` configuration
 * overrides from the in-app "About & Settings" hub (`prefs.get` / `prefs.set`).
 *
 * Each override is validated with the exact same rules as `normalizeConfig`
 * (`validateEditableConfigValue`) and stored under `state.settings.configOverrides`,
 * never touching `cordis.patch.yml`. Applying writes synchronously to the mutable
 * `core.config` object (and `storage.setMaxBackups`) makes every consumer see the
 * new value on its next read without restarting the host.
 *
 * @module dsh-agent-control-center/modules/prefs
 */
import { badRequest } from '../core/errors.js'
import { CONFIG_DEFAULTS, EDITABLE_CONFIG_FIELDS, normalizeConfig, validateEditableConfigValue } from '../core/index.js'

const MODULE_ID = 'prefs'
const MODULE_ORDER = 90
const CACHE_TTL_MS = 5_000

const REDACTED_KEY = '[redacted]'
function redactProviders(list) {
  if (!Array.isArray(list)) return list
  return list.map((entry) => {
    if (entry === null || typeof entry !== 'object') return entry
    const copy = { ...entry }
    if (typeof copy.apiKey === 'string' && copy.apiKey.length > 0) copy.apiKey = REDACTED_KEY
    return copy
  })
}

export default function createModule(core) {
  const { storage, log } = core
  let lastLoadAt = 0

  /** Read overrides from state.json (with light TTL to tolerate multi-tab edits). */
  async function syncFromState(force = false) {
    if (!force && lastLoadAt > 0 && Date.now() - lastLoadAt < CACHE_TTL_MS) {
      return core.getConfigOverrides()
    }
    try {
      const state = await storage.readState()
      const raw = state?.settings?.configOverrides
      const clean = {}
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [key, value] of Object.entries(raw)) {
          if (!EDITABLE_CONFIG_FIELDS.includes(key)) continue
          try {
            clean[key] = validateEditableConfigValue(key, value, core.config)
          } catch (error) {
            log.warn(`忽略无效的设置覆盖 ${key}：${String(error?.message ?? error)}`)
          }
        }
      }
      core.applyConfigOverrides(clean)
      lastLoadAt = Date.now()
      return core.getConfigOverrides()
    } catch (error) {
      log.warn(`读取插件设置覆盖失败：${String(error?.message ?? error)}`)
      return core.getConfigOverrides()
    }
  }

  const defaultValues = new Map()
  function normalizedDefault(key) {
    if (!defaultValues.has(key)) defaultValues.set(key, normalizeConfig({ [key]: CONFIG_DEFAULTS[key] })[key])
    return defaultValues.get(key)
  }

  async function buildView() {
    const overrides = await syncFromState(false)
    const explicit = core.explicitConfigKeys instanceof Set ? core.explicitConfigKeys : new Set()
    const fields = {}
    for (const key of EDITABLE_CONFIG_FIELDS) {
      const hasOverride = Object.hasOwn(overrides, key)
      const isSecretField = key === 'quotaProviders'
      const defaultValue = normalizedDefault(key)
      fields[key] = {
        value: isSecretField ? redactProviders(core.config[key]) : core.config[key],
        defaultValue: isSecretField ? redactProviders(defaultValue) : defaultValue,
        hasOverride,
        source: hasOverride ? 'state' : (explicit.has(key) ? 'config' : 'default'),
      }
    }
    return {
      available: true,
      generatedAt: new Date().toISOString(),
      editable: [...EDITABLE_CONFIG_FIELDS],
      fields,
      overrides: { ...overrides, ...(Object.hasOwn(overrides, 'quotaProviders') ? { quotaProviders: redactProviders(overrides.quotaProviders) } : {}) },
    }
  }

  return {
    id: MODULE_ID,
    title: 'nav.prefs',
    order: MODULE_ORDER,
    requires: [],
    async init() {
      await syncFromState(true)
    },
    probe: () => ({ state: 'FULL', detail: '' }),
    methods: {
      'prefs.get': async () => buildView(),
      'prefs.set': async (params) => {
        const p = params !== null && typeof params === 'object' ? params : {}
        const entries = p.entries !== null && typeof p.entries === 'object' && !Array.isArray(p.entries) ? p.entries : null
        const reset = Array.isArray(p.reset) ? p.reset.filter((k) => typeof k === 'string') : []
        if (entries === null && reset.length === 0) {
          throw badRequest('prefs.set: 需要提供 entries 或 reset')
        }
        // Validate everything up-front before touching disk.
        const validated = {}
        if (entries !== null) {
          for (const [key, value] of Object.entries(entries)) {
            try {
              let candidateValue = value
              if (key === 'quotaProviders' && Array.isArray(value)) {
                const existing = Array.isArray(core.config.quotaProviders) ? core.config.quotaProviders : []
                candidateValue = value.map((item) => {
                  if (item !== null && typeof item === 'object' && item.apiKey === REDACTED_KEY) {
                    const orig = existing.find((e) => e && e.id === item.id)
                    const next = { ...item }
                    if (orig && typeof orig.apiKey === 'string') next.apiKey = orig.apiKey
                    else delete next.apiKey
                    return next
                  }
                  return item
                })
              }
              validated[key] = validateEditableConfigValue(key, candidateValue, core.config)
            } catch (error) {
              throw badRequest(`设置项 ${key} 不合法：${String(error?.message ?? error)}`)
            }
          }
        }
        for (const key of reset) {
          if (!EDITABLE_CONFIG_FIELDS.includes(key)) throw badRequest(`字段不可重置：${key}`)
        }
        let nextMap = {}
        await storage.updateState((draft) => {
          const settings = draft?.settings !== null && typeof draft?.settings === 'object' ? { ...draft.settings } : {}
          const current = settings.configOverrides !== null && typeof settings.configOverrides === 'object' && !Array.isArray(settings.configOverrides)
            ? { ...settings.configOverrides }
            : {}
          for (const key of reset) delete current[key]
          for (const [key, value] of Object.entries(validated)) {
            current[key] = value
          }
          settings.configOverrides = current
          nextMap = current
          draft.settings = settings
          return draft
        })
        // Re-validate stored map and apply synchronously.
        const clean = {}
        for (const [key, value] of Object.entries(nextMap)) {
          if (!EDITABLE_CONFIG_FIELDS.includes(key)) continue
          try {
            clean[key] = validateEditableConfigValue(key, value, core.config)
          } catch {
            // skip invalid stored entry
          }
        }
        core.applyConfigOverrides(clean)
        lastLoadAt = Date.now()
        await storage.audit({
          op: 'prefs.set',
          target: 'settings.configOverrides',
          result: 'ok',
          detail: `set=${Object.keys(validated).join(',') || '-'} reset=${reset.join(',') || '-'}`,
        }).catch(() => {})
        return buildView()
      },
    },
  }
}
