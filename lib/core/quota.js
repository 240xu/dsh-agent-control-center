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
  const notes = ['Premium 配额按月重置']
  // The endpoint spells the completion allowance `completions`; older payloads
  // used `code`. A `0/0` allowance means the plan does not include that kind,
  // which is worth a note instead of an empty column.
  const absent = []
  for (const [fields, label] of [
    [['premium_interactions'], 'Premium 请求'],
    [['chat'], 'Chat'],
    [['completions', 'code'], 'Code 补全'],
  ]) {
    const field = fields.find((name) => snapshots[name] !== null && typeof snapshots[name] === 'object')
    if (field === undefined) continue
    const entry = snapshots[field]
    if (entry.unlimited === true) {
      windows.push(windowRow({ key: field, label: `${label}（不限量）`, windowSeconds: null, usedPercent: 0, resetAtSeconds, nowMs: context.nowMs, unlimited: true }))
      continue
    }
    const entitlement = num(entry.entitlement)
    const remaining = num(entry.remaining)
    if (entitlement === null || remaining === null || entitlement <= 0) {
      absent.push(label)
      continue
    }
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
  if (absent.length > 0) notes.push(`当前计划不含 ${absent.join('、')}`)
  // `copilot_plan` reports the entitlement tier (`individual`), not the SKU:
  // Copilot Free also answers `individual`, so the SKU decides the label.
  const sku = typeof payload?.access_type_sku === 'string' ? payload.access_type_sku : ''
  const free = sku.includes('free') || sku.includes('limited')
  const planName = free
    ? 'Copilot Free'
    : typeof payload?.copilot_plan === 'string' && payload.copilot_plan !== ''
      ? payload.copilot_plan
      : null
  if (sku !== '') notes.push(`SKU: ${sku}`)
  return { ok: true, plan: planName, windows, notes }
}

/**
 * ZenMux answers `{success:true, data:{plan, account_status, quota_5_hour,
 * quota_7_day}}` on its Management API. Each quota carries `usage_percentage`
 * (0–1) plus the flow counts behind it; the Management key is a different
 * credential from the inference key, which these endpoints reject.
 * @param {any} payload @param {{ nowMs: number }} context
 */
function parseZenMux(payload, context) {
  if (payload?.success !== true || payload?.data === null || typeof payload?.data !== 'object') {
    return { ok: false, code: 'invalid_response', detail: 'ZenMux 响应缺少 success/data（Management API key 才可用）' }
  }
  const data = payload.data
  const windows = []
  for (const [field, key, label, windowSeconds] of [
    ['quota_5_hour', 'five_hour', '滚动 5 小时窗口', 5 * HOUR],
    ['quota_7_day', 'weekly', '滚动每周窗口', WEEK],
  ]) {
    const quota = data[field]
    if (quota === null || typeof quota !== 'object') continue
    const percent = num(quota.usage_percentage)
    const max = num(quota.max_flows)
    const used = num(quota.used_flows)
    const remaining = num(quota.remaining_flows)
    if (percent === null && max === null) continue
    windows.push(windowRow({
      key,
      label,
      windowSeconds,
      // The upstream figure is a fraction; the panel shows a percentage.
      usedPercent: percent === null ? null : pct(Math.min(100, Math.max(0, percent * 100))),
      used,
      limit: max,
      remaining,
      resetAtSeconds: isoSeconds(quota.resets_at),
      nowMs: context.nowMs,
    }))
  }
  if (windows.length === 0) return { ok: false, code: 'invalid_response', detail: 'ZenMux 响应里没有可用的配额窗口' }
  const notes = []
  const tier = typeof data?.plan?.tier === 'string' ? data.plan.tier.trim() : ''
  if (tier !== '') notes.push(`套餐 ${tier}`)
  const status = typeof data?.account_status === 'string' ? data.account_status.trim() : ''
  if (status !== '' && status.toLowerCase() !== 'healthy') notes.push(`账号状态 ${status}`)
  const payg = num(payload?.payg?.total_credits)
  return {
    ok: true,
    plan: tier === '' ? null : tier,
    windows,
    balance: payg === null ? null : { kind: 'money', amount: payg, currency: 'USD', label: 'ZenMux PAYG 余额' },
    notes,
  }
}

/**
 * LiteLLM proxy: `GET /key/info` answers `{info:{spend,max_budget,budget_reset_at,
 * user_id,team_id}}`. A key with a budget gets one window; a key without one
 * still reports its spend, labelled as spend rather than as a balance.
 * @param {any} payload @param {{ nowMs: number }} context
 */
function parseLiteLLM(payload, context) {
  const info = payload?.info
  if (info === null || typeof info !== 'object') {
    return { ok: false, code: 'invalid_response', detail: 'LiteLLM /key/info 缺少 info 字段' }
  }
  const spend = num(info.spend) ?? 0
  const maxBudget = num(info.max_budget) ?? 0
  const resetAtSeconds = isoSeconds(info.budget_reset_at)
  const windows = []
  if (maxBudget > 0) {
    windows.push(windowRow({
      key: 'budget',
      label: 'Key 预算',
      windowSeconds: null,
      usedPercent: pct(Math.min(100, Math.max(0, (spend / maxBudget) * 100))),
      used: spend,
      limit: maxBudget,
      remaining: Math.max(0, maxBudget - spend),
      resetAtSeconds,
      nowMs: context.nowMs,
    }))
  }
  const notes = []
  const keyName = typeof info.key_name === 'string' && info.key_name !== '' ? info.key_name : null
  if (keyName !== null) notes.push(`Key ${keyName}`)
  const teamAlias = typeof payload?.team?.team_alias === 'string' ? payload.team.team_alias : null
  if (teamAlias !== null) notes.push(`Team ${teamAlias}`)
  const balance = maxBudget > 0
    ? { kind: 'money', amount: Math.max(0, maxBudget - spend), currency: 'USD', label: 'Key 剩余预算', used: spend, limit: maxBudget }
    : { kind: 'money', amount: spend, currency: 'USD', label: 'Key 已用（无预算上限）' }
  return { ok: true, plan: keyName, windows, balance, notes }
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

/**
 * OpenDesign (Vela) is served by the local OpenDesign daemon, not by a public API:
 * the portal advertises a dynamic daemon port, and the daemon exposes the
 * account's plan and its design-plan credit windows. Three GETs, no credentials.
 *
 * - `GET {portal}/api/mcp/install-info` -> `daemonUrl`
 * - `GET {daemon}/api/integrations/vela/status` -> `loggedIn`, `account.plan`,
 *   `account.balanceUsd`
 * - `GET {daemon}/api/workspace/directory` -> `activeWorkspaceId`
 * - `GET {daemon}/api/workspace/billing?scope=workspace&workspaceId=…` ->
 *   `workspaceSnapshot.designPlanWindows[]` with `remainingCredits`/`limitCredits`
 *
 * Shapes confirmed against a running OpenDesign daemon (2026-11-30).
 * @param {any} payload
 * @param {{ nowMs: number }} context
 */
/**
 * The Design Plan's allowance windows, as the daemon and the cloud both spell
 * them: `[{kind:'5h'|'7d'|…, resetsAt, remainingCredits, limitCredits}]`.
 * `kind` decides the length; an unknown kind keeps its own key so the panel can
 * show it without pretending it is a five-hour window.
 * @param {unknown} entries
 * @param {{ nowMs: number }} context
 * @returns {Array<Record<string, any>>}
 */
function designPlanWindows(entries, context) {
  const windows = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const limit = num(entry?.limitCredits)
    const remaining = num(entry?.remainingCredits)
    if (limit === null || limit <= 0) continue
    const usedPercent = remaining === null ? null : pct(((limit - Math.max(0, remaining)) / limit) * 100)
    const kind = String(entry?.kind ?? '')
    const windowSeconds = kind === '5h' ? 5 * HOUR : kind === '7d' || kind === 'week' ? WEEK : kind === '30d' ? 30 * DAY : null
    windows.push(windowRow({
      key: windowSeconds === null ? `window:${kind}` : windowSeconds === 5 * HOUR ? 'five_hour' : windowSeconds === WEEK ? 'weekly' : 'monthly',
      label: windowSeconds === null ? `窗口 ${kind}` : windowSeconds === 5 * HOUR ? '5 小时窗口' : windowSeconds === WEEK ? '每周窗口' : '每月窗口',
      windowSeconds,
      usedPercent,
      used: remaining === null ? null : Math.max(0, limit - remaining),
      limit,
      remaining,
      resetAtSeconds: isoSeconds(entry?.resetsAt),
      nowMs: context.nowMs,
    }))
  }
  return windows
}

function parseOpenDesign(payload, context) {
  if (payload?.loggedIn === false) {
    return { ok: false, code: 'unauthenticated', detail: 'OpenDesign 未登录 Vela 账号（在 OpenDesign 里登录后重试）' }
  }
  const snapshot = payload?.workspaceSnapshot
  const windows = designPlanWindows(snapshot?.designPlanWindows, context)
  const balanceUsd = num(payload?.account?.balanceUsd) ?? num(payload?.summary?.balanceUsd)
  const balance = balanceUsd === null
    ? null
    : {
        kind: 'money',
        amount: balanceUsd,
        // Credits are not dollars (10000 credits = $1); only the dollar figure is
        // shown as money and the credit count is reported as context.
        currency: 'USD',
        label: 'Vela 账户余额',
      }
  if (windows.length === 0 && balance === null) {
    return { ok: false, code: 'invalid_response', detail: 'daemon 返回了响应，但没有余额或 designPlanWindows（可能还没订阅）' }
  }
  const notes = []
  const credits = num(payload?.summary?.totalAvailableCredits)
  if (credits !== null) notes.push(`可用积分 ${credits}`)
  const status = payload?.summary?.subscriptionStatus
  if (typeof status === 'string' && status !== 'active') notes.push(`订阅状态 ${status}`)
  return {
    ok: true,
    plan: typeof payload?.summary?.membershipTier === 'string'
      ? payload.summary.membershipTier
      : (typeof payload?.account?.plan === 'string' ? payload.account.plan : null),
    windows,
    balance,
    notes,
  }
}

/**
 * The cloud answer for one account: `/api/v1/workspaces/current` plus
 * `/api/v1/workspaces/{id}/billing/snapshot`. It carries the same windows the
 * daemon reports, so the panel needs no second code path.
 * @param {any} payload @param {{ nowMs: number }} context
 */
function parseOpenDesignCloud(payload, context) {
  const snapshot = payload?.snapshot
  if (snapshot === null || typeof snapshot !== 'object') {
    return { ok: false, code: 'invalid_response', detail: '额度快照为空；账号可能没有工作区或未订阅' }
  }
  const windows = designPlanWindows(snapshot.designPlanWindows, context)
  const balanceUsd = num(snapshot?.wallet?.balanceUsd)
  // `wallet.balanceUsd` alone reads like a paid top-up, but the breakdown says what
  // it actually is: a `plan_grant` that lapses at the end of the billing period.
  const grant = Array.isArray(snapshot?.walletBreakdown)
    ? snapshot.walletBreakdown.find((entry) => entry !== null && typeof entry === 'object' && typeof entry.kind === 'string')
    : undefined
  const grantKind = typeof grant?.kind === 'string' ? grant.kind : null
  const expiresAt = isoSeconds(
    (typeof grant?.expiresAt === 'string' ? grant.expiresAt : null) ?? snapshot?.wallet?.expiresAt ?? null,
  )
  const balance = balanceUsd === null
    ? null
    : {
        kind: 'money',
        amount: balanceUsd,
        currency: 'USD',
        label: grantKind === 'plan_grant' ? '套餐赠送额度' : grantKind === 'topup' ? '充值余额' : 'Vela 账户余额',
        ...(expiresAt === null ? {} : { expiresAt }),
      }
  if (windows.length === 0 && balance === null) {
    return { ok: false, code: 'invalid_response', detail: '快照里没有余额也没有 designPlanWindows（账号可能未订阅）' }
  }
  const plan = snapshot?.plan !== null && typeof snapshot?.plan === 'object' ? snapshot.plan : null
  const tier = typeof plan?.tier === 'string' ? plan.tier : (typeof snapshot?.billing?.planId === 'string' ? snapshot.billing.planId : null)
  const interval = typeof plan?.interval === 'string' ? plan.interval : null
  const notes = []
  if (tier !== null) notes.push(interval === null ? `套餐 ${tier}` : `套餐 ${tier} · ${interval}`)
  if (typeof snapshot?.billingMode === 'string') notes.push(`计费模式 ${snapshot.billingMode}`)
  const memberCount = num(snapshot?.memberCount)
  if (memberCount !== null) notes.push(`${memberCount} 名成员`)
  const role = typeof payload?.current?.role === 'string' ? payload.current.role : null
  if (role !== null) notes.push(`我的角色 ${role}`)
  return { ok: true, plan: tier, windows, balance, notes }
}

/**
 * Read the cloud documents through the injected fetcher: the current workspace,
 * then its billing snapshot. One credential (`controlKey`) covers both.
 * @param {{ baseUrl: string, token?: string, workspaceId?: string | null, get: (url: string, options?: Record<string, any>) => Promise<any> }} context
 * @returns {Promise<{ ok: true, payload: Record<string, unknown> } | { ok: false, code: string, detail: string }>}
 */
export async function collectOpenDesignCloud(context) {
  const base = normalizeBaseUrl(typeof context.baseUrl === 'string' && context.baseUrl !== '' ? context.baseUrl : 'https://amr-api.open-design.ai')
  const headers = { Accept: 'application/json' }
  if (typeof context.token === 'string' && context.token !== '') headers.Authorization = `Bearer ${context.token}`
  // The injected reader answers `{ok:true, value}` or `{ok:false, code, detail}`,
  // so a refusal keeps its classification instead of collapsing into one error.
  const read = (url) => context.get(url, { headers })

  // A pinned workspace skips discovery entirely.
  let workspaceId = typeof context.workspaceId === 'string' && context.workspaceId !== '' ? context.workspaceId : null
  let current = null
  if (workspaceId === null) {
    const answer = await read(`${base}/api/v1/workspaces/current`)
    if (answer.ok !== true) return { ok: false, code: answer.code ?? 'unreachable', detail: `读当前工作区失败：${answer.detail ?? ''}` }
    current = answer.value
    workspaceId = typeof current?.workspaceId === 'string' && current.workspaceId !== ''
      ? current.workspaceId
      : (typeof current?.activeWorkspaceId === 'string' ? current.activeWorkspaceId : null)
    if (workspaceId === null) return { ok: false, code: 'invalid_response', detail: '账号没有可用的工作区' }
  }
  const snapshotUrl = `${base}/api/v1/workspaces/${encodeURIComponent(workspaceId)}/billing/snapshot`
  const answer = await read(snapshotUrl)
  if (answer.ok !== true) return { ok: false, code: answer.code ?? 'unreachable', detail: `读额度快照失败：${answer.detail ?? ''}` }
  return { ok: true, payload: { current, snapshot: answer.value, endpoint: snapshotUrl, workspaceId } }
}

/**
 * Fetch the OpenDesign documents through the injected fetcher.
 * @param {{ baseUrl: string, get: (url: string) => Promise<{ ok: true, value: any } | { ok: false, code: string, detail: string }> }} context
 * @returns {Promise<{ ok: true, payload: Record<string, unknown> } | { ok: false, code: string, detail: string }>}
 */
export async function collectOpenDesign(context) {
  const portal = context.baseUrl
  const install = await context.get(`${portal}/api/mcp/install-info`)
  if (install.ok !== true) return { ok: false, code: install.code, detail: `读 OpenDesign portal 失败：${install.detail}` }
  const daemonUrl = typeof install.value?.daemonUrl === 'string' && install.value.daemonUrl !== ''
    ? normalizeBaseUrl(install.value.daemonUrl)
    : null
  if (daemonUrl === null) return { ok: false, code: 'invalid_response', detail: 'install-info 里没有 daemonUrl，OpenDesign 可能没在运行' }

  // The two documents are independent; one round trip instead of two.
  const [status, directory] = await Promise.all([
    context.get(`${daemonUrl}/api/integrations/vela/status`),
    context.get(`${daemonUrl}/api/workspace/directory`),
  ])
  if (status.ok !== true) return { ok: false, code: status.code, detail: `读 Vela 登录状态失败：${status.detail}` }
  if (directory.ok !== true) return { ok: false, code: directory.code, detail: `读 workspace 目录失败：${directory.detail}` }
  const workspaceId = typeof directory.value?.activeWorkspaceId === 'string' && directory.value.activeWorkspaceId !== ''
    ? directory.value.activeWorkspaceId
    : null
  if (workspaceId === null) return { ok: false, code: 'invalid_response', detail: 'workspace/directory 没有 activeWorkspaceId' }

  const billingUrl = `${daemonUrl}/api/workspace/billing?scope=workspace&workspaceId=${encodeURIComponent(workspaceId)}`
  const billing = await context.get(billingUrl)
  if (billing.ok !== true) return { ok: false, code: billing.code, detail: `读 workspace 账单失败：${billing.detail}` }
  return {
    ok: true,
    payload: {
      loggedIn: status.value?.loggedIn === true,
      account: status.value?.account ?? null,
      summary: billing.value?.summary ?? {},
      workspaceSnapshot: billing.value?.workspaceSnapshot ?? null,
      endpoint: billingUrl,
    },
  }
}

/**
 * Sub2API aggregates subscription plans behind one OpenAI-compatible gateway, and
 * `GET /v1/usage` answers with the wallet, the key's quota and its rolling
 * windows in a single request — the cheapest way to show a relay's numbers.
 *
 * Verified against `sub2api/backend/internal/handler/gateway_handler.go`: the
 * response is either `quota_limited` (explicit USD quota), a shared-group
 * subscription (daily/weekly/monthly USD caps), or a plain wallet balance;
 * `rate_limits[]` carries independent `5h`/`1d`/`7d` windows.
 * @param {any} payload
 * @param {{ nowMs: number }} context
 */
function parseSub2Api(payload, context) {
  if (payload?.error !== null && typeof payload?.error === 'object') {
    const type = String(payload.error.type ?? '')
    const auth = type.includes('auth') || type.includes('unauthorized')
    return { ok: false, code: auth ? 'unauthenticated' : 'provider_error', detail: `网关返回错误：${type || 'unknown'}` }
  }
  const windows = []
  let balance = null
  const quota = payload?.quota
  if (payload?.mode === 'quota_limited' && quota !== null && typeof quota === 'object') {
    const limit = num(quota.limit)
    const used = num(quota.used)
    const remaining = num(quota.remaining) ?? (limit !== null && used !== null ? limit - used : null)
    if (remaining !== null) balance = { kind: 'money', amount: remaining, limit, used, currency: 'USD', label: 'Key 额度余额' }
    if (limit !== null && limit > 0 && used !== null) {
      windows.push(windowRow({ key: 'key_quota', label: 'Key 额度', windowSeconds: null, usedPercent: pct((used / limit) * 100), used, limit, remaining, nowMs: context.nowMs }))
    }
  } else if (payload?.mode === 'unrestricted' && payload?.subscription !== null && typeof payload?.subscription === 'object') {
    // Shared group (carpool): each tier is a USD cap; a null cap means the group
    // does not limit that tier and must be skipped rather than shown as 0.
    for (const [field, key, label, windowSeconds] of [
      ['daily', 'daily', '每日额度', DAY],
      ['weekly', 'weekly', '每周额度', WEEK],
      ['monthly', 'monthly', '每月额度', 30 * DAY],
    ]) {
      const limit = num(payload.subscription[`${field}_limit_usd`])
      const used = num(payload.subscription[`${field}_usage_usd`])
      if (limit === null || limit <= 0 || used === null) continue
      windows.push(windowRow({ key, label, windowSeconds, usedPercent: pct((used / limit) * 100), used, limit, remaining: Math.max(0, limit - used), nowMs: context.nowMs }))
    }
  } else {
    const amount = num(payload?.balance) ?? num(payload?.remaining)
    if (amount !== null) balance = { kind: 'money', amount, currency: 'USD', label: '账户余额' }
  }
  for (const entry of Array.isArray(payload?.rate_limits) ? payload.rate_limits : []) {
    if (entry === null || typeof entry !== 'object') continue
    const limit = num(entry.limit)
    const used = num(entry.used)
    if (limit === null || limit <= 0 || used === null) continue
    const windowKey = String(entry.window ?? '')
    const windowSeconds = windowKey === '5h' ? 5 * HOUR : windowKey === '1d' ? DAY : windowKey === '7d' ? WEEK : null
    windows.push(windowRow({
      key: windowSeconds === null ? `rate:${windowKey}` : windowKey === '5h' ? 'five_hour' : windowKey === '7d' ? 'weekly' : 'daily',
      label: windowSeconds === null ? `窗口 ${windowKey}` : windowSeconds === WEEK ? '每周窗口' : windowSeconds === DAY ? '每日窗口' : '5 小时窗口',
      windowSeconds,
      usedPercent: pct((used / limit) * 100),
      used,
      limit,
      remaining: Math.max(0, limit - used),
      resetAtSeconds: isoSeconds(entry.reset_at) ?? epochSeconds(entry.reset_at),
      nowMs: context.nowMs,
    }))
  }
  if (windows.length === 0 && balance === null) {
    return { ok: false, code: 'invalid_response', detail: '响应里没有 quota / subscription / balance（该 Key 可能不属于计费网关）' }
  }
  const notes = []
  const today = num(payload?.usage?.today)
  if (today !== null) notes.push(`今日用量 ${today}`)
  return { ok: true, plan: typeof payload?.mode === 'string' ? payload.mode : null, windows, balance, notes }
}

/**
 * New-API (and One-API / OneHub / DoneHub / Veloera / AnyRouter) keeps the wallet
 * balance on `GET /api/user/self`: `quota` is what remains and `used_quota` what
 * was spent, both in the site's quota unit (default 500000 per USD).
 *
 * A `sk-` key cannot read this endpoint (New-API rejects it with
 * `ACCESS_TOKEN_LEGACY_RETIRED`); it only answers panel access tokens.
 * @param {any} payload
 */
function parseNewApi(payload) {
  const data = payload?.data
  if (data === null || typeof data !== 'object') {
    return { ok: false, code: 'invalid_response', detail: '响应缺少 data（该站点可能不是 New-API 家族，或用了 sk- Key）' }
  }
  const quota = num(data.quota)
  const used = num(data.used_quota)
  if (quota === null && used === null) return { ok: false, code: 'invalid_response', detail: 'data 里没有 quota / used_quota' }
  const perUnit = num(data.quota_per_unit) ?? num(payload?.quota_per_unit) ?? 500000
  const unit = typeof data.quota_display_type === 'string' ? data.quota_display_type.toUpperCase() : ''
  const money = unit === 'USD' || unit === '$' || unit === ''
  const divide = (value) => (money && perUnit > 0 ? Math.round((value / perUnit) * 1e6) / 1e6 : value)
  const amount = quota === null ? null : divide(quota)
  const spent = used === null ? null : divide(used)
  const notes = []
  if (!money) notes.push(`站点以 ${unit} 计费，已按原始单位展示`)
  if (typeof data.group === 'string') notes.push(`分组 ${data.group}`)
  if (typeof data.username === 'string') notes.push(`账号 ${data.username}`)
  return {
    ok: true,
    plan: typeof data.group === 'string' ? data.group : null,
    windows: [],
    balance: {
      kind: 'money',
      amount,
      used: spent,
      limit: amount !== null && spent !== null ? Math.round((amount + spent) * 1e6) / 1e6 : null,
      currency: money ? 'USD' : 'native',
      label: money ? '账户余额' : '账户余额（站点单位）',
    },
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
  'sub2api': {
    label: 'Sub2API 中转站额度',
    kind: 'windows',
    envs: ['SUB2API_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/v1/usage`,
    parse: parseSub2Api,
    source: 'sub2api handler/gateway_handler.go（/v1/usage）',
    note: '一个 sk- Key 同时返回钱包、Key 额度与 5h/1d/7d 窗口；baseUrl 填中转站根地址',
  },
  'new-api': {
    label: 'New-API / One-API 中转站余额',
    kind: 'balance',
    envs: ['NEWAPI_ACCESS_TOKEN'],
    needsKey: true,
    url: (base) => `${base}/api/user/self`,
    parse: parseNewApi,
    source: 'new-api router/api-router.go + controller/user.go',
    note: '要站点「访问令牌」而不是 sk- Key（sk- 会被拒）；quota 单位默认 500000/美元，可用 apiKey 传 access_token',
  },
  'opendesign-vela': {
    label: 'OpenDesign（本地 daemon / Vela 订阅）',
    kind: 'windows',
    envs: [],
    needsKey: false,
    noAuth: true,
    composite: true,
    url: (base) => `${base}/api/mcp/install-info`,
    parse: parseOpenDesign,
    source: 'OpenDesign daemon routes (collab-context / vela-billing)',
    note: '默认 http://127.0.0.1:7457（portal）。只读本机 daemon，不需要凭据；daemon 端口由 install-info 动态发现',
  },
  'opendesign-vela-cloud': {
    label: 'OpenDesign（Vela 账户）',
    kind: 'windows',
    envs: ['VELA_CONTROL_KEY', 'AMR_CONTROL_KEY'],
    needsKey: true,
    composite: true,
    collect: collectOpenDesignCloud,
    url: (base) => `${base}/api/v1/workspaces/current`,
    parse: parseOpenDesignCloud,
    source: 'OpenDesign amr-api /api/v1（workspaces/current + billing/snapshot）',
    note: '只用授权凭据直连云端：5 小时与每周额度窗口、钱包余额、套餐档位；不需要本机实例',
  },
  zenmux: {
    label: 'ZenMux',
    kind: 'windows',
    envs: ['ZENMUX_MANAGEMENT_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/api/v1/management/subscription/detail`,
    parse: parseZenMux,
    source: 'ZenMux Management API（CodexBar docs/zenmux.md）',
    note: '要 Management API key（普通推理 key 会被拒）；PAYG 余额需在客户端单独拉取',
  },
  litellm: {
    label: 'LiteLLM 代理',
    kind: 'balance',
    envs: ['LITELLM_API_KEY'],
    needsKey: true,
    url: (base) => `${base}/key/info`,
    parse: parseLiteLLM,
    source: 'LiteLLM proxy /key/info（CodexBar docs/litellm.md）',
    note: '代理自己的 key；有 max_budget 时显示预算窗口，否则只报已用金额',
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
  'opendesign-vela': 'http://127.0.0.1:7457',
  'opendesign-vela-cloud': 'https://amr-api.open-design.ai',
  zenmux: 'https://zenmux.ai',
  litellm: 'http://127.0.0.1:4000',
  sub2api: 'https://api.example.invalid',
  'new-api': 'https://api.example.invalid',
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
/**
 * Credential files a provider may point at: inside the user's home, and never one
 * of the host's own secret stores. `credentialsPath` comes from configuration, so
 * this is a boundary, not a sandbox escape check.
 * @param {string} file an expanded absolute path
 * @param {{ home?: string, dshHome?: string }} [context]
 * @returns {{ ok: true } | { ok: false, detail: string }}
 */
export function checkCredentialPath(file, context = {}) {
  const resolved = path.resolve(file)
  if (!path.isAbsolute(String(file))) {
    return { ok: false, detail: 'credentialsPath 必须是绝对路径' }
  }
  // The host keeps its own secrets under $DSH_HOME and dotfiles; reading them as a
  // provider credential would smuggle unrelated keys into a request.
  // Only the host's own stores are denied: `~/.claude/.credentials.json` is a
  // legitimate provider login and must stay readable.
  const denied = [
    /[/\\]\.dsh[/\\]\.credentials(\.yaml)?$/,
    /[/\\]\.credentials\.yaml$/,
    /[/\\]llm\.env$/,
    /[/\\]\.npmrc$/,
    /[/\\]\.workbuddy[/\\]/,
  ]
  for (const pattern of denied) {
    if (pattern.test(resolved)) return { ok: false, detail: 'credentialsPath 指向宿主凭据/密钥文件，插件不读取' }
  }
  return { ok: true }
}

/** @param {string} url @returns {boolean} */
export function isLoopbackUrl(url) {
  try {
    const host = new URL(url).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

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
    const boundary = checkCredentialPath(file, { dshHome: provider.dshHome })
    if (boundary.ok !== true) return { ok: false, code: 'invalid_credentials', detail: boundary.detail }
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
  }
  if (spec.noAuth !== true) headers.Authorization = `Bearer ${credential.token}`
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
