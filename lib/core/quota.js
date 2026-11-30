/**
 * Provider catalog for subscription windows and account balances.
 *
 * Endpoint knowledge is copied from working DSH plugins and first-party clients,
 * not from official documentation; every entry names its source and every parser
 * reports `invalid_response` instead of inventing a number.
 *
 * - Claude Code `~/.claude/.credentials.json` → `GET /api/oauth/usage`
 *   (dsh-usage-limits, dsh-provider-quota, OpenUsage)
 * - Codex CLI `~/.codex/auth.json` → `GET {base}/wham/usage`
 *   (usagenometer, dsh-provider-quota, OpenUsage)
 * - Z.ai / Zhipu coding plan (dsh-usage-dock, dsh-quota-monitor, OpenUsage)
 * - Command Code `~/.commandcode/auth.json` (dsh-provider-quota, OpenUsage)
 * - OpenCode Go (dsh-multi-quota, dsh-provider-quota, usagenometer)
 * - MiniMax coding plan (dsh-quota-monitor)
 * - Gemini Code Assist (dsh-provider-quota, OpenUsage)
 * - GitHub Copilot (aistat, OpenUsage)
 * - OpenRouter, DeepSeek, Moonshot, xAI (documented API keys; OpenUsage)
 * - Xiaomi MiMo balance and token plan (dsh-quota-monitor)
 *
 * The documented providers are ordinary API-key calls. The rest are the private
 * endpoints the vendor's own client uses, so they can change without notice;
 * that is why a parse failure is a typed status and never a guess.
 *
 * @module dsh-agent-control-center/core/quota
 */
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const HOUR = 3600
const DAY = 24 * HOUR
const WEEK = 7 * DAY

/** @param {string} value @returns {string} */
export function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return path.join(homedir(), value.slice(2))
  return value
}

/** @param {unknown} value @returns {number | null} */
function num(value) {
  if (value === null || value === undefined || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** @param {unknown} value @returns {number | null} */
function pct(value) {
  const parsed = num(value)
  if (parsed === null) return null
  return Math.max(0, Math.min(100, Math.round(parsed * 10) / 10))
}

/** Several endpoints report remaining percentage; this model stores used. */
function usedFromRemaining(remaining) {
  const value = pct(remaining)
  return value === null ? null : Math.round((100 - value) * 10) / 10
}

/** @param {unknown} value epoch seconds, accepting milliseconds */
function epochSeconds(value) {
  const parsed = num(value)
  if (parsed === null || parsed <= 0) return null
  return parsed >= 1e11 ? Math.round(parsed / 1000) : Math.round(parsed)
}

/** @param {unknown} value RFC3339 string */
function isoSeconds(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? Math.round(parsed / 1000) : null
}

/**
 * @param {object} input
 * @returns {Record<string, unknown>}
 */
function windowRow(input) {
  const resetAt = input.resetAtSeconds ?? null
  const nowMs = input.nowMs ?? Date.now()
  return {
    key: input.key,
    label: input.label,
    windowSeconds: input.windowSeconds ?? null,
    usedPercent: input.usedPercent ?? null,
    resetAt: resetAt === null ? null : new Date(resetAt * 1000).toISOString(),
    resetsInSeconds: input.resetsInSeconds ?? (resetAt === null ? null : Math.max(0, resetAt - Math.round(nowMs / 1000))),
    used: input.used ?? null,
    limit: input.limit ?? null,
    remaining: input.remaining ?? null,
    unlimited: input.unlimited === true,
  }
}

/* -------------------------------------------------------------------------- */
/* Parsers                                                                    */
/* -------------------------------------------------------------------------- */

/** @param {any} payload @param {{ nowMs: number }} context */
function parseAnthropic(payload, context) {
  const windows = []
  for (const [field, key, label, windowSeconds] of [
    ['five_hour', 'five_hour', '5 小时窗口', 5 * HOUR],
    ['seven_day', 'seven_day', '7 天窗口', WEEK],
    ['seven_day_opus', 'seven_day_opus', '7 天窗口（Opus）', WEEK],
    ['seven_day_sonnet', 'seven_day_sonnet', '7 天窗口（Sonnet）', WEEK],
  ]) {
    const bucket = payload?.[field]
    if (bucket === null || typeof bucket !== 'object') continue
    const used = pct(bucket.utilization)
    if (used === null) continue
    windows.push(windowRow({ key, label, windowSeconds, usedPercent: used, resetAtSeconds: isoSeconds(bucket.resets_at), nowMs: context.nowMs }))
  }
  const extra = payload?.extra_usage
  const balance = extra !== null && typeof extra === 'object' && extra.is_enabled === true
    ? { kind: 'credit', amount: num(extra.used_credits), limit: num(extra.monthly_limit), currency: 'USD', label: '额外用量（按量付费）' }
    : null
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: '响应里没有 five_hour / seven_day 等窗口字段' }
  return { ok: true, plan: typeof payload?.subscription_type === 'string' ? payload.subscription_type : null, windows, balance, notes: [] }
}

/** @param {any} payload @param {{ nowMs: number }} context */
function parseCodex(payload, context) {
  const windows = []
  const push = (source, key, label) => {
    if (source === null || typeof source !== 'object') return
    const used = pct(source.used_percent)
    if (used === null) return
    windows.push(windowRow({
      key,
      label,
      windowSeconds: num(source.limit_window_seconds),
      usedPercent: used,
      resetAtSeconds: epochSeconds(source.reset_at),
      resetsInSeconds: num(source.reset_after_seconds),
      nowMs: context.nowMs,
    }))
  }
  push(payload?.rate_limit?.primary_window, 'primary', '主窗口')
  push(payload?.rate_limit?.secondary_window, 'secondary', '次窗口')
  for (const entry of Array.isArray(payload?.additional_rate_limits) ? payload.additional_rate_limits : []) {
    if (entry === null || typeof entry !== 'object') continue
    const name = typeof entry.limit_name === 'string' && entry.limit_name !== '' ? entry.limit_name : String(entry.metered_feature ?? '额外额度')
    push(entry.rate_limit?.primary_window, `extra:${name}`, `${name} 5 小时窗口`)
    push(entry.rate_limit?.secondary_window, `extra:${name}:weekly`, `${name} 周窗口`)
  }
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: '响应里没有 rate_limit 窗口字段' }
  const credits = payload?.credits
  const balance = credits !== null && typeof credits === 'object' && num(credits.balance) !== null
    ? { kind: 'credit', amount: num(credits.balance), currency: 'USD', label: 'ChatGPT 额度余额' }
    : null
  return { ok: true, plan: typeof payload?.plan_type === 'string' ? payload.plan_type : null, windows, balance, notes: [] }
}

/** Zhipu window codes: `unit:3` counts hours, `unit:6` counts weeks. */
const ZAI_UNIT_SECONDS = Object.freeze({ 3: HOUR, 6: WEEK })

/** @param {any} payload @param {{ nowMs: number }} context */
function parseZaiPlan(payload, context) {
  const data = payload?.data
  if (data === null || typeof data !== 'object') {
    return { ok: false, code: 'invalid_response', detail: '响应缺少 data.limits（可能未开通编码套餐，或区域不对）' }
  }
  const windows = []
  const notes = []
  for (const limit of Array.isArray(data.limits) ? data.limits : []) {
    if (limit === null || typeof limit !== 'object') continue
    const type = String(limit.type ?? '')
    if (type === 'TIME_LIMIT') continue
    const unit = num(limit.unit)
    const count = num(limit.number)
    const windowSeconds = unit !== null && count !== null && ZAI_UNIT_SECONDS[unit] !== undefined ? ZAI_UNIT_SECONDS[unit] * count : null
    const used = pct(limit.percentage)
    if (used === null && num(limit.currentValue) === null) continue
    const isWeekly = windowSeconds !== null && windowSeconds >= WEEK
    windows.push(windowRow({
      key: windowSeconds === null ? `${type || 'limit'}:${String(limit.unit ?? '')}:${String(limit.number ?? '')}` : isWeekly ? 'weekly' : 'five_hour',
      label: windowSeconds === null ? '额度窗口' : isWeekly ? '每周窗口' : '5 小时窗口',
      windowSeconds,
      usedPercent: used,
      resetAtSeconds: epochSeconds(limit.nextResetTime),
      used: num(limit.currentValue),
      limit: num(limit.usage),
      remaining: num(limit.remaining),
      nowMs: context.nowMs,
    }))
    if (windowSeconds === null) notes.push('存在未知窗口编码（unit/number），已按原样展示')
  }
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: 'data.limits 里没有任何额度窗口' }
  return { ok: true, plan: typeof data.planName === 'string' ? data.planName : null, windows, notes }
}

/** @param {any} payload @param {{ nowMs: number }} context */
function parseCommandCode(payload, context) {
  const limits = payload?.windowLimits
  if (limits === null || typeof limits !== 'object') {
    return { ok: false, code: 'invalid_response', detail: '响应缺少 windowLimits（纯按量付费账号没有滚动窗口）' }
  }
  const windows = []
  for (const [field, key, label, windowSeconds] of [
    ['fiveHour', 'five_hour', '5 小时窗口', 5 * HOUR],
    ['weekly', 'weekly', '每周窗口', WEEK],
  ]) {
    const entry = limits[field]
    if (entry === null || typeof entry !== 'object') continue
    const cap = num(entry.cap)
    const used = num(entry.used)
    if (used === null) continue
    windows.push(windowRow({
      key,
      label,
      windowSeconds,
      usedPercent: cap !== null && cap > 0 ? pct((used / cap) * 100) : null,
      used,
      limit: cap,
      remaining: cap !== null ? Math.max(0, cap - used) : null,
      resetAtSeconds: epochSeconds(entry.resetAt),
      nowMs: context.nowMs,
    }))
  }
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: 'windowLimits 里没有 fiveHour / weekly 数据' }
  const credits = payload?.credits
  const balance = credits !== null && typeof credits === 'object'
    ? { kind: 'credit', amount: num(credits.monthlyCredits), currency: 'credits', label: '本月剩余积分' }
    : null
  return { ok: true, plan: typeof payload?.planId === 'string' ? payload.planId : null, windows, balance, notes: [] }
}

/** @param {any} payload @param {{ nowMs: number }} context */
function parseOpenCodeGo(payload, context) {
  const usage = payload?.usage
  if (usage === null || typeof usage !== 'object') {
    return { ok: false, code: 'invalid_response', detail: '响应缺少 usage（Go 套餐未开通或密钥不属于 Go）' }
  }
  const windows = []
  for (const [field, key, label, windowSeconds] of [
    ['rolling', 'rolling', '滚动 5 小时窗口', 5 * HOUR],
    ['weekly', 'weekly', '每周窗口', WEEK],
    ['monthly', 'monthly', '每月窗口', 30 * DAY],
  ]) {
    const entry = usage[field]
    if (entry === null || typeof entry !== 'object') continue
    const used = pct(entry.percent)
    if (used === null) continue
    windows.push(windowRow({ key, label, windowSeconds, usedPercent: used, resetAtSeconds: isoSeconds(entry.resetsAt), nowMs: context.nowMs }))
  }
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: 'usage 里没有 rolling / weekly / monthly 百分比' }
  return { ok: true, plan: 'opencode-go', windows, notes: [] }
}

/** @param {any} payload @param {{ nowMs: number }} context */
function parseMinimax(payload, context) {
  const entries = Array.isArray(payload?.model_remains) ? payload.model_remains : []
  const general = entries.find((entry) => entry?.model_name === 'general') ?? entries[0]
  if (general === null || general === undefined) {
    return { ok: false, code: 'invalid_response', detail: '响应缺少 model_remains（没有编码套餐额度）' }
  }
  const windows = []
  const fiveHour = num(general.current_interval_remaining_percent)
  if (fiveHour !== null) {
    windows.push(windowRow({
      key: 'five_hour',
      label: '5 小时窗口',
      windowSeconds: 5 * HOUR,
      usedPercent: usedFromRemaining(fiveHour),
      resetAtSeconds: epochSeconds(general.end_time),
      nowMs: context.nowMs,
    }))
  }
  const weekly = num(general.current_weekly_remaining_percent)
  if (weekly !== null) {
    windows.push(windowRow({
      key: 'weekly',
      label: '每周窗口',
      windowSeconds: WEEK,
      usedPercent: usedFromRemaining(weekly),
      resetAtSeconds: epochSeconds(general.weekly_end_time),
      nowMs: context.nowMs,
    }))
  }
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: '接口没有返回剩余百分比' }
  const boost = num(general.weekly_boost_permille)
  return {
    ok: true,
    plan: typeof general.model_name === 'string' ? general.model_name : null,
    windows,
    notes: boost !== null && boost > 1000 ? [`周额度加速 ${boost / 1000}×`] : [],
  }
}

/** @param {unknown} modelId @returns {string | undefined} */
function geminiFamily(modelId) {
  if (typeof modelId !== 'string') return undefined
  const lower = modelId.toLowerCase()
  if (lower.includes('pro')) return 'Gemini Pro'
  if (lower.includes('flash-lite')) return 'Gemini Flash Lite'
  if (lower.includes('flash')) return 'Gemini Flash'
  return undefined
}

/** @param {any} payload @param {{ nowMs: number }} context */
function parseGeminiQuota(payload, context) {
  const buckets = Array.isArray(payload?.buckets) ? payload.buckets : []
  /** @type {Map<string, Record<string, unknown>>} */
  const groups = new Map()
  const loose = []
  for (const bucket of buckets) {
    if (bucket === null || typeof bucket !== 'object') continue
    const fraction = num(bucket.remainingFraction)
    if (fraction === null) continue
    const used = pct((1 - Math.max(0, Math.min(1, fraction))) * 100)
    const resetAtSeconds = isoSeconds(bucket.resetTime) ?? epochSeconds(bucket.resetTime)
    const family = geminiFamily(bucket.modelId)
    if (family === undefined) {
      loose.push(windowRow({
        key: `model:${String(bucket.modelId ?? 'unknown')}`,
        label: String(bucket.modelId ?? 'Code Assist 配额'),
        windowSeconds: null,
        usedPercent: used,
        resetAtSeconds,
        nowMs: context.nowMs,
      }))
      continue
    }
    const current = groups.get(family)
    if (current === undefined || Number(used) > Number(current.usedPercent)) {
      groups.set(family, windowRow({ key: `gemini:${family}`, label: family, windowSeconds: null, usedPercent: used, resetAtSeconds, nowMs: context.nowMs }))
    }
  }
  const windows = [...groups.values()]
  if (windows.length === 0) windows.push(...loose.slice(0, 5))
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: '响应缺少 buckets[].remainingFraction' }
  return { ok: true, plan: null, windows, notes: ['Code Assist 按模型分组，百分比取该组最紧张的一档'] }
}

/** @param {any} payload @param {{ nowMs: number }} context */
function parseCopilot(payload, context) {
  const snapshots = payload?.quota_snapshots
  if (snapshots === null || typeof snapshots !== 'object') {
    return { ok: false, code: 'invalid_response', detail: '响应缺少 quota_snapshots（令牌可能没有 Copilot 权限）' }
  }
  const resetAtSeconds = isoSeconds(payload?.quota_reset_date_utc) ?? isoSeconds(payload?.quota_reset_date)
  const windows = []
  for (const [field, label] of [['premium_interactions', 'Premium 请求'], ['chat', 'Chat'], ['code', 'Code 补全']]) {
    const entry = snapshots[field]
    if (entry === null || typeof entry !== 'object') continue
    if (entry.unlimited === true) {
      windows.push(windowRow({ key: field, label: `${label}（不限量）`, windowSeconds: null, usedPercent: 0, resetAtSeconds, nowMs: context.nowMs, unlimited: true }))
      continue
    }
    const entitlement = num(entry.entitlement)
    const remaining = num(entry.remaining)
    if (entitlement === null || remaining === null || entitlement <= 0) continue
    const used = Math.max(0, entitlement - remaining)
    windows.push(windowRow({
      key: field,
      label,
      windowSeconds: null,
      usedPercent: pct((used / entitlement) * 100),
      used,
      limit: entitlement,
      remaining,
      resetAtSeconds,
      nowMs: context.nowMs,
    }))
  }
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: 'quota_snapshots 里没有可用的配额字段' }
  return { ok: true, plan: typeof payload?.copilot_plan === 'string' ? payload.copilot_plan : null, windows, notes: ['Premium 配额按月重置'] }
}

/** @param {any} payload */
function parseOpenRouter(payload) {
  const data = payload?.data ?? payload
  const total = num(data?.total_credits)
  const used = num(data?.total_usage)
  if (total === null) return { ok: false, code: 'invalid_response', detail: '响应缺少 data.total_credits' }
  return {
    ok: true,
    plan: null,
    windows: [],
    balance: {
      kind: 'money',
      amount: Math.round((total - (used ?? 0)) * 1e6) / 1e6,
      limit: total,
      used: used ?? 0,
      currency: 'USD',
      label: '可用额度（总额 − 已用）',
    },
    notes: ['total_usage 是历史累计值'],
  }
}

/** @param {any} payload */
function parseDeepSeek(payload) {
  const infos = payload?.balance_infos
  const info = Array.isArray(infos) ? infos[0] : infos
  const amount = num(info?.total_balance)
  if (amount === null) return { ok: false, code: 'invalid_response', detail: '响应缺少 balance_infos[].total_balance' }
  const notes = []
  if (num(info.granted_balance) !== null) notes.push(`赠金 ${num(info.granted_balance)}`)
  if (num(info.topped_up_balance) !== null) notes.push(`充值 ${num(info.topped_up_balance)}`)
  if (payload?.is_available === false) notes.push('账号当前不可用')
  return { ok: true, plan: null, windows: [], balance: { kind: 'money', amount, currency: String(info.currency ?? 'CNY'), label: '账户余额' }, notes }
}

/** @param {any} payload */
function parseMoonshot(payload) {
  const data = payload?.data ?? payload
  const amount = num(data?.available_balance) ?? num(data?.balance) ?? num(data?.cash_balance)
  if (amount === null) return { ok: false, code: 'invalid_response', detail: '响应里没有可用余额字段' }
  const notes = []
  if (num(data.voucher_balance) !== null) notes.push(`代金券 ${num(data.voucher_balance)}`)
  if (num(data.cash_balance) !== null) notes.push(`现金 ${num(data.cash_balance)}`)
  return {
    ok: true,
    plan: null,
    windows: [],
    balance: { kind: 'money', amount, currency: String(data.currency ?? 'CNY'), label: '可用余额' },
    notes,
  }
}

/** @param {any} payload */
function parseXai(payload) {
  const remaining = num(payload?.remaining_balance)
  const spent = num(payload?.spent_balance)
  const granted = num(payload?.total_granted)
  const amount = remaining ?? (granted !== null && spent !== null ? granted - spent : null)
  if (amount === null) return { ok: false, code: 'invalid_response', detail: '响应里没有 remaining_balance / total_granted' }
  return {
    ok: true,
    plan: typeof payload?.name === 'string' ? payload.name : null,
    windows: [],
    balance: { kind: 'money', amount, limit: granted, used: spent, currency: 'USD', label: '剩余额度' },
    notes: Array.isArray(payload?.allowed_models) ? [`可用模型 ${payload.allowed_models.length} 个`] : [],
  }
}

/** @param {any} payload @param {{ nowMs: number }} context */
function parseXiaomi(payload, context) {
  const quota = payload?.quota
  if (quota !== null && typeof quota === 'object') {
    const total = num(quota.total_credits)
    const remaining = num(quota.remaining_credits)
    if (total !== null && remaining !== null && total > 0) {
      const notes = []
      if (typeof payload?.plan_code === 'string') notes.push(`套餐 ${payload.plan_code}`)
      const end = payload?.period && typeof payload.period === 'object' ? isoSeconds(payload.period.end_at) : null
      if (end !== null) notes.push(`周期至 ${new Date(end * 1000).toISOString().slice(0, 10)}`)
      return {
        ok: true,
        plan: typeof payload?.plan_code === 'string' ? payload.plan_code : null,
        windows: [windowRow({
          key: 'plan',
          label: '本期套餐',
          windowSeconds: null,
          usedPercent: pct(((total - remaining) / total) * 100),
          used: total - remaining,
          limit: total,
          remaining,
          resetAtSeconds: end,
          nowMs: context.nowMs,
        })],
        notes,
      }
    }
  }
  const infos = payload?.balance_infos
  const info = Array.isArray(infos) ? infos[0] : infos
  const amount = num(info?.total_available)
  if (amount === null) return { ok: false, code: 'invalid_response', detail: '响应里没有余额或套餐额度' }
  const notes = []
  if (num(info.cash_balance) !== null) notes.push(`现金 ${num(info.cash_balance)}`)
  if (num(info.gift_balance) !== null) notes.push(`赠金 ${num(info.gift_balance)}`)
  return {
    ok: true,
    plan: null,
    windows: [],
    balance: { kind: 'money', amount, currency: String(info?.currency ?? 'CNY'), label: '账户余额' },
    notes,
  }
}

/* -------------------------------------------------------------------------- */
/* Credential pickers                                                         */
/* -------------------------------------------------------------------------- */

/** @param {any} document @returns {{ token: string, plan?: string } | null} */
function pickClaude(document) {
  const oauth = document?.claudeAiOauth ?? document
  const token = typeof oauth?.accessToken === 'string' ? oauth.accessToken : oauth?.access_token
  if (typeof token !== 'string' || token === '') return null
  return { token, plan: typeof oauth?.subscriptionType === 'string' ? oauth.subscriptionType : undefined }
}

/** @param {any} document @returns {{ token: string, accountId?: string } | null} */
function pickCodex(document) {
  const tokens = document?.tokens ?? document
  const token = typeof tokens?.access_token === 'string' ? tokens.access_token : tokens?.accessToken
  if (typeof token !== 'string' || token === '') return null
  const accountId = typeof tokens?.account_id === 'string'
    ? tokens.account_id
    : (typeof document?.account_id === 'string' ? document.account_id : undefined)
  return { token, accountId }
}

/** @param {any} document @param {string[]} keys @returns {{ token: string } | null} */
function pickLoose(document, keys) {
  for (const key of keys) {
    const value = document?.[key]
    if (typeof value === 'string' && value !== '') return { token: value }
  }
  return null
}

/**
 * `gh` keeps `oauth_token:` in its YAML host map; only the token is read.
 * @param {string} text
 * @returns {{ token: string } | null}
 */
function pickGhToken(text) {
  if (typeof text !== 'string') return null
  const match = /oauth_token:\s*(\S+)/.exec(text)
  return match === null ? null : { token: match[1] }
}

/* -------------------------------------------------------------------------- */
/* Catalog                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * @typedef {object} ProviderSpec
 * @property {string} label
 * @property {'windows' | 'balance'} kind
 * @property {string[]} envs Environment variables that may hold the credential, most preferred first.
 * @property {Array<{ path: string, json?: boolean, pick?: (document: any) => { token: string, accountId?: string, plan?: string } | null }>} [files]
 * @property {boolean} [needsKey] True when the provider has no local login file.
 * @property {(baseUrl: string) => string} url
 * @property {'GET' | 'POST'} [method]
 * @property {(context: { accountId?: string }) => Record<string, string>} [headers]
 * @property {(context: { project?: string }) => any} [body]
 * @property {(payload: any, context: { nowMs: number }) => Record<string, unknown>} parse
 * @property {string} source Where the endpoint knowledge came from.
 * @property {string} [note]
 */

/** @type {Record<string, ProviderSpec>} */
export const CATALOG = {
  'anthropic-oauth': {
    label: 'Claude 订阅（Claude Code 登录）',
    kind: 'windows',
    envs: [],
    files: [
      { path: '~/.claude/.credentials.json', pick: pickClaude },
      { path: '~/.claude/credentials.json', pick: pickClaude },
    ],
    url: (base) => `${base}/api/oauth/usage`,
    headers: () => ({ 'anthropic-beta': 'oauth-2025-04-20' }),
    parse: parseAnthropic,
    source: 'dsh-usage-limits / dsh-provider-quota / OpenUsage',
  },
  'codex-chatgpt': {
    label: 'ChatGPT / Codex 订阅',
    kind: 'windows',
    envs: [],
    files: [{ path: '~/.codex/auth.json', pick: pickCodex }],
    url: (base) => (base.includes('/backend-api') ? `${base}/wham/usage` : `${base}/api/codex/usage`),
    headers: (context) => (typeof context.accountId === 'string' && context.accountId !== '' ? { 'ChatGPT-Account-Id': context.accountId } : {}),
    parse: parseCodex,
    source: 'usagenometer / dsh-provider-quota / OpenUsage',
  },
  'zai-coding-plan': {
    label: 'Z.ai / 智谱编码套餐',
    kind: 'windows',
    envs: ['ZAI_API_KEY', 'ZHIPUAI_API_KEY', 'ZHIPU_API_KEY', 'BIGMODEL_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/api/monitor/usage/quota/limit`,
    parse: parseZaiPlan,
    source: 'dsh-usage-dock / dsh-quota-monitor / OpenUsage',
  },
  'command-code': {
    label: 'Command Code',
    kind: 'windows',
    envs: ['COMMANDCODE_API_KEY', 'COMMAND_CODE_API_KEY'],
    files: [{ path: '~/.commandcode/auth.json', pick: (document) => pickLoose(document, ['apiKey', 'api_key', 'key', 'token', 'accessToken', 'access_token']) }],
    url: (base) => `${base}/alpha/billing/credits`,
    parse: parseCommandCode,
    source: 'dsh-provider-quota / OpenUsage',
  },
  'opencode-go': {
    label: 'OpenCode Go',
    kind: 'windows',
    envs: ['OPENCODE_GO_API_KEY', 'OPENCODE_API_KEY', 'ZEN_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/zen/go/v1/usage`,
    parse: parseOpenCodeGo,
    source: 'dsh-multi-quota / dsh-provider-quota / usagenometer',
  },
  'minimax-coding-plan': {
    label: 'MiniMax 编码套餐',
    kind: 'windows',
    envs: ['MINIMAX_API_KEY', 'MINIMAX_CN_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/v1/api/openplatform/coding_plan/remains`,
    parse: parseMinimax,
    source: 'dsh-quota-monitor',
  },
  'gemini-code-assist': {
    label: 'Gemini Code Assist（Gemini CLI 登录）',
    kind: 'windows',
    envs: [],
    files: [{ path: '~/.gemini/oauth_creds.json', pick: (document) => pickLoose(document, ['access_token', 'accessToken']) }],
    url: (base) => `${base}/v1internal:retrieveUserQuota`,
    method: 'POST',
    body: (context) => ({ project: context.project ?? '' }),
    parse: parseGeminiQuota,
    source: 'dsh-provider-quota / OpenUsage',
    note: '需要 Google Cloud 项目 ID（配置 project，或用 GOOGLE_CLOUD_PROJECT 环境变量）',
  },
  'github-copilot': {
    label: 'GitHub Copilot',
    kind: 'windows',
    envs: ['COPILOT_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN'],
    files: [{ path: '~/.config/gh/hosts.yml', json: false }],
    url: (base) => `${base}/copilot_internal/user`,
    headers: () => ({ Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }),
    parse: parseCopilot,
    source: 'aistat / OpenUsage',
  },
  openrouter: {
    label: 'OpenRouter',
    kind: 'balance',
    envs: ['OPENROUTER_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/api/v1/credits`,
    parse: parseOpenRouter,
    source: 'OpenUsage / dsh-quota-monitor',
  },
  deepseek: {
    label: 'DeepSeek',
    kind: 'balance',
    envs: ['DEEPSEEK_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/user/balance`,
    parse: parseDeepSeek,
    source: 'OpenUsage / dsh-quota-monitor',
  },
  moonshot: {
    label: 'Moonshot / Kimi API',
    kind: 'balance',
    envs: ['MOONSHOT_API_KEY', 'MOONSHOTAI_API_KEY', 'KIMI_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/v1/users/me/balance`,
    parse: parseMoonshot,
    source: 'OpenUsage / dsh-quota-monitor',
  },
  xai: {
    label: 'xAI / Grok',
    kind: 'balance',
    envs: ['XAI_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/api-key`,
    parse: parseXai,
    source: 'OpenUsage',
  },
  'xiaomi-mimo': {
    label: '小米 MiMo',
    kind: 'balance',
    envs: ['XIAOMI_API_KEY', 'MIMO_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/v1/platform/balance`,
    parse: parseXiaomi,
    source: 'dsh-quota-monitor',
  },
}

/** Accepted flavours; anything else is a configuration error. */
export const QUOTA_FLAVORS = Object.freeze(Object.keys(CATALOG))

/** Default base URLs; a region override goes through the provider's `baseUrl`. */
export const DEFAULT_BASE_URLS = Object.freeze({
  'anthropic-oauth': 'https://api.anthropic.com',
  'codex-chatgpt': 'https://chatgpt.com/backend-api',
  'zai-coding-plan': 'https://api.z.ai',
  'command-code': 'https://api.commandcode.ai',
  'opencode-go': 'https://opencode.ai',
  'minimax-coding-plan': 'https://api.minimaxi.com',
  'gemini-code-assist': 'https://cloudcode-pa.googleapis.com',
  'github-copilot': 'https://api.github.com',
  openrouter: 'https://openrouter.ai',
  deepseek: 'https://api.deepseek.com',
  moonshot: 'https://api.moonshot.cn',
  xai: 'https://api.x.ai',
  'xiaomi-mimo': 'https://api.xiaomimimo.com',
})

/** @param {string} value @returns {string} */
export function normalizeBaseUrl(value) {
  return value.replace(/\/+$/, '')
}

/**
 * Resolve one credential: configuration key, then named env var, then the
 * provider's declared env vars, then a configured file, then its login files.
 * @param {ProviderSpec} spec
 * @param {{ apiKey?: string | null, apiKeyEnv?: string | null, credentialsPath?: string | null }} provider
 * @returns {Promise<{ ok: true, credential: { token: string, accountId?: string, plan?: string } } | { ok: false, code: string, detail: string }>}
 */
export async function resolveCredential(spec, provider) {
  if (typeof provider.apiKey === 'string' && provider.apiKey.length > 0) return { ok: true, credential: { token: provider.apiKey } }
  if (typeof provider.apiKeyEnv === 'string' && provider.apiKeyEnv.length > 0) {
    const value = process.env[provider.apiKeyEnv]
    if (typeof value !== 'string' || value.length === 0) {
      return { ok: false, code: 'unauthenticated', detail: `环境变量 ${provider.apiKeyEnv} 未设置` }
    }
    return { ok: true, credential: { token: value } }
  }
  for (const env of spec.envs) {
    const value = process.env[env]
    if (typeof value === 'string' && value.length > 0) return { ok: true, credential: { token: value } }
  }
  if (typeof provider.credentialsPath === 'string' && provider.credentialsPath.length > 0) {
    const file = expandHome(provider.credentialsPath)
    if (file.endsWith('.yml') || file.endsWith('.yaml')) return readYamlToken(file)
    // An explicit path still uses the flavour's own picker: a Claude file nests
    // the token under `claudeAiOauth`, and a generic lookup would miss it.
    const picker = (spec.files ?? []).find((entry) => entry.pick !== undefined)?.pick
    return readCredentialFile(file, picker ?? ((document) => pickLoose(document, ['token', 'accessToken', 'access_token', 'apiKey', 'api_key', 'key'])))
  }
  let lastReason = null
  for (const entry of spec.files ?? []) {
    const file = expandHome(entry.path)
    const result = entry.json === false
      ? await readYamlToken(file)
      : await readCredentialFile(file, entry.pick ?? ((document) => pickLoose(document, ['token', 'accessToken', 'access_token'])))
    if (result.ok === true) return result
    lastReason = result
    if (result.code === 'invalid_credentials') return result
  }
  if (lastReason !== null && lastReason.code === 'unauthenticated' && !lastReason.detail.includes('找不到')) return lastReason
  const expected = (spec.files ?? []).map((entry) => entry.path)
  return {
    ok: false,
    code: 'unauthenticated',
    detail: expected.length === 0
      ? `没有可用凭据：配置 apiKey / apiKeyEnv${(spec.envs ?? []).length === 0 ? '' : `（或环境变量 ${spec.envs.join(' / ')}）`}`
      : `找不到登录文件：${expected.join(' 或 ')}（或配置 apiKey 环境变量 ${(spec.envs ?? []).join(' / ') || '—'}）`,
  }
}

/**
 * @param {string} file
 * @param {(document: any) => { token: string, accountId?: string, plan?: string } | null} pick
 * @returns {Promise<{ ok: true, credential: { token: string, accountId?: string, plan?: string } } | { ok: false, code: string, detail: string }>}
 */
async function readCredentialFile(file, pick) {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, code: 'unauthenticated', detail: `找不到 ${file}` }
    return { ok: false, code: 'invalid_credentials', detail: `读取 ${file} 失败（${String(error?.code ?? error)}）` }
  }
  let document
  try {
    document = JSON.parse(raw)
  } catch {
    return { ok: false, code: 'invalid_credentials', detail: `${file} 不是合法 JSON` }
  }
  const picked = pick(document)
  if (picked === null || typeof picked.token !== 'string' || picked.token === '') {
    return { ok: false, code: 'unauthenticated', detail: `${file} 里没有可用登录令牌（可能是 API key 模式）` }
  }
  return { ok: true, credential: picked }
}

/** @param {string} file @returns {Promise<{ ok: true, credential: { token: string } } | { ok: false, code: string, detail: string }>} */
async function readYamlToken(file) {
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, code: 'unauthenticated', detail: `找不到 ${file}` }
    return { ok: false, code: 'invalid_credentials', detail: `读取 ${file} 失败` }
  }
  const picked = pickGhToken(raw)
  return picked === null
    ? { ok: false, code: 'unauthenticated', detail: `${file} 里没有 oauth_token（先运行 gh auth login）` }
    : { ok: true, credential: picked }
}

/**
 * The HTTP request one provider needs.
 * @param {ProviderSpec} spec
 * @param {{ id: string, baseUrl: string, organization?: string, project?: string }} provider
 * @param {{ token: string, accountId?: string }} credential
 * @returns {{ url: string, method: 'GET' | 'POST', headers: Record<string, string>, body: string | undefined }}
 */
export function requestFor(spec, provider, credential) {
  const url = spec.url(provider.baseUrl)
  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'application/json',
    'User-Agent': 'dsh-agent-control-center/quota-probe',
    Authorization: `Bearer ${credential.token}`,
  }
  if (typeof spec.headers === 'function') Object.assign(headers, spec.headers({ accountId: credential.accountId }))
  if (provider.flavor === 'zai-coding-plan') {
    if (typeof provider.organization === 'string' && provider.organization !== '') headers['Bigmodel-Organization'] = provider.organization
    if (typeof provider.project === 'string' && provider.project !== '') headers['Bigmodel-Project'] = provider.project
  }
  let body
  if (spec.method === 'POST') {
    body = JSON.stringify(typeof spec.body === 'function' ? spec.body({ project: provider.project }) : {})
    headers['Content-Type'] = 'application/json'
  }
  return { url, method: spec.method ?? 'GET', headers, body }
}

/**
 * Classify a failed response without echoing the body.
 * @param {number} status
 * @param {Record<string, string | string[]>} headers
 * @returns {{ code: string, detail: string, retryAfterSeconds?: number }}
 */
export function classifyFailure(status, headers = {}) {
  const raw = headers['retry-after']
  const value = Array.isArray(raw) ? raw[0] : raw
  const retryAfterSeconds = num(value) !== null && Number(value) > 0 ? Math.round(Number(value)) : undefined
  const withRetry = (result) => (retryAfterSeconds === undefined ? result : { ...result, retryAfterSeconds })
  if (status === 401 || status === 403) return withRetry({ code: 'unauthenticated', detail: `认证被拒绝（HTTP ${status}）：登录可能已过期，或该账号不支持这个端点` })
  if (status === 429) return withRetry({ code: 'rate_limited', detail: '被提供方限流（HTTP 429）' })
  if (status === 404) return withRetry({ code: 'not_found', detail: '端点不存在（HTTP 404）：地址或接口版本可能变了' })
  if (status >= 500) return withRetry({ code: 'provider_error', detail: `提供方服务错误（HTTP ${status}）` })
  return withRetry({ code: 'request_failed', detail: `请求失败（HTTP ${status}）` })
}
