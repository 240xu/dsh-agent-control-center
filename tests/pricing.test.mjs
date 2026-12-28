/**
 * Price sources and DeepSeek peak windows: the two inputs the usage panel's cost
 * column depends on. Pure functions only — no host, no ledger.
 */
import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { peakState, DEFAULT_PEAK_WINDOWS, normalisePeakWindows, normaliseHolidays } from '../lib/core/peak-window.js'
import { builtinPriceFor, deepseekBuiltinPrices, loadPriceTable, normalizePriceOverrides, resolvePrices, DEEPSEEK_PRICE_AS_OF } from '../lib/core/price-table.js'
import { offPeakEligible } from '../lib/core/usage-ledger.js'
import { costBreakdown, costOfSplit, priceResolver, totalsOf } from '../lib/core/usage-ledger.js'
import { normalizeConfig } from '../lib/core/index.js'

/** @param {string} iso */
const at = (iso) => new Date(iso).getTime()

test('peak: the published UTC windows on a weekday', () => {
  // 2026-12-02 is a Wednesday.
  assert.equal(peakState(at('2026-12-02T00:59:00Z')).state, 'off-peak')
  assert.equal(peakState(at('2026-12-02T01:00:00Z')).state, 'peak')
  assert.equal(peakState(at('2026-12-02T03:59:00Z')).state, 'peak')
  assert.equal(peakState(at('2026-12-02T04:00:00Z')).state, 'off-peak')
  assert.equal(peakState(at('2026-12-02T06:00:00Z')).state, 'peak')
  assert.equal(peakState(at('2026-12-02T09:59:00Z')).state, 'peak')
  assert.equal(peakState(at('2026-12-02T10:00:00Z')).state, 'off-peak')
})

test('peak: weekends and configured holidays are off-peak all day', () => {
  // 2026-12-05 is a Saturday, 12-06 a Sunday.
  assert.equal(peakState(at('2026-12-05T02:00:00Z')).state, 'off-peak')
  assert.equal(peakState(at('2026-12-05T02:00:00Z')).reason, 'weekend')
  assert.equal(peakState(at('2026-12-06T07:00:00Z')).state, 'off-peak')
  const holiday = peakState(at('2026-12-02T02:00:00Z'), { holidays: ['2026-12-02'] })
  assert.equal(holiday.state, 'off-peak')
  assert.equal(holiday.reason, 'holiday')
})

test('peak: next change is the next window boundary', () => {
  const before = peakState(at('2026-12-02T00:30:00Z'))
  assert.equal(before.nextChangeAt, '2026-12-02T01:00:00.000Z')
  const inside = peakState(at('2026-12-02T02:00:00Z'))
  assert.equal(inside.nextChangeAt, '2026-12-02T04:00:00.000Z')
})

test('peak: configured windows and holidays are validated', () => {
  assert.equal(normalisePeakWindows([]), null, 'an empty list means the default rule')
  assert.deepEqual(normalisePeakWindows([{ days: [1, 3], fromMinutes: 60, toMinutes: 120 }]), [{ days: [1, 3], fromMinutes: 60, toMinutes: 120 }])
  assert.throws(() => normalisePeakWindows([{ days: [], fromMinutes: 60, toMinutes: 120 }]), /days must list weekday numbers/)
  assert.throws(() => normalisePeakWindows([{ days: [1], fromMinutes: 120, toMinutes: 60 }]), /must end after it starts/)
  assert.throws(() => normaliseHolidays(['2026/12/02']), /must be YYYY-MM-DD/)
  assert.deepEqual(normaliseHolidays(['2026-12-02']), ['2026-12-02'])
  assert.equal(DEFAULT_PEAK_WINDOWS.length, 2)
})

test('prices: the built-in DeepSeek list is dated and priced per million', () => {
  const list = deepseekBuiltinPrices()
  assert.equal(DEEPSEEK_PRICE_AS_OF, '2026-12-02')
  const flash = list.find((entry) => entry.model === 'deepseek-flash')
  assert.equal(flash.input, 0.3)
  assert.equal(flash.output, 1.2)
  assert.equal(flash.cacheRead, 0.006)
  const pro = list.find((entry) => entry.model === 'deepseek-v4-pro')
  assert.equal(pro.input, 1.32)
})

test('prices: a LiteLLM table converts per-token costs to per-million', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'acc-price-'))
  const file = path.join(dir, 'model_prices_and_context_window.json')
  await writeFile(file, JSON.stringify({
    'relay-x': { input_cost_per_token: 1e-6, output_cost_per_token: 4e-6, cache_read_input_token_cost: 0.5e-6 },
    sample_spec: { input_cost_per_token: 0, output_cost_per_token: 0 },
    broken: { input_cost_per_token: 'x' },
  }))
  const table = await loadPriceTable(file)
  assert.equal(table.available, true)
  assert.equal(table.entries.length, 1, 'unusable rows are skipped')
  assert.equal(table.entries[0].model, 'relay-x')
  assert.equal(table.entries[0].input, 1)
  assert.equal(table.entries[0].output, 4)
  assert.equal(table.entries[0].cacheRead, 0.5)
})

test('prices: an absent or malformed table degrades without throwing', async () => {
  assert.equal((await loadPriceTable('')).available, false)
  const missing = await loadPriceTable('/nonexistent/model_prices.json')
  assert.equal(missing.available, false)
  assert.match(String(missing.reason), /不存在/)
  const dir = await mkdtemp(path.join(tmpdir(), 'acc-price-'))
  const bad = path.join(dir, 'bad.json')
  await writeFile(bad, '{ not json')
  assert.match(String((await loadPriceTable(bad)).reason), /不是合法 JSON/)
})

test('prices: costOfSplit prices the peak and off-peak halves separately', () => {
  const price = { model: 'm', currency: 'USD', input: 1, output: 2, cacheRead: 1, cacheWrite: 1 }
  const bucket = {
    // Top level is the sum of the halves: 2M input + 1M output = 3M tokens.
    inputTokens: 2_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 2,
    peak: { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 },
    offPeak: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 },
  }
  // Peak half (1M@1 + 1M@2 = 3) + off-peak half (1M@0.5 = 0.5) = 3.5; flat is 4.
  const split = costOfSplit(totalsOf(bucket), price, 0.5)
  assert.equal(split.method, 'split')
  assert.equal(split.amount, 3.5)
  assert.equal(split.offPeakShare, 1 / 3)
  assert.equal(costOfSplit(totalsOf({ ...bucket, peak: undefined, offPeak: undefined }), price, 0.5).amount, 4)
  assert.equal(costOfSplit(totalsOf({ ...bucket, peak: undefined, offPeak: undefined }), price, 0.5).method, 'flat')
  assert.equal(costOfSplit(totalsOf({ ...bucket, peak: undefined, offPeak: undefined }), null).amount, null)
})

test('prices: configuration wins over the table, and the table over the built-in list', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'acc-price-'))
  const file = path.join(dir, 't.json')
  await writeFile(file, JSON.stringify({ 'deepseek-flash': { input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 } }))
  const table = await loadPriceTable(file)
  const configured = [{ provider: 'relay', model: 'deepseek-flash', input: 1, output: 1 }]
  const merged = resolvePrices({ configured, table, builtin: true })
  assert.equal(merged.prices.length, 3, 'config + table + one built-in model survived')
  assert.equal(merged.source, 'mixed')
  assert.deepEqual(merged.counts, { configured: 1, overrides: 0, table: 1, builtin: 1 })
  const builtinOnly = resolvePrices({ builtin: true })
  assert.equal(builtinOnly.source, 'builtin')
  assert.equal(builtinOnly.counts.configured, 0)
  assert.equal(resolvePrices({}).source, 'none')
})

test('prices: DeepSeek family ids resolve to the published family rate', () => {
  const flash = builtinPriceFor('deepseek-v4.1-flash')
  assert.equal(flash.input, 0.3, 'every Flash spelling bills at the Flash rate')
  for (const id of ['deepseek-v4.1-flash-eco', 'deepseek/deepseek-v4.1-flash', 'deepseek-v4-flash', 'DEEPSEEK-FLASH']) {
    assert.equal(builtinPriceFor(id).input, 0.3, id)
  }
  assert.equal(builtinPriceFor('deepseek-v4-pro').input, 1.32)
  // Non-DeepSeek and unknown families stay unpriced rather than guessed.
  assert.equal(builtinPriceFor('moonshotai/kimi-k3.1-pro'), null)
  assert.equal(builtinPriceFor('hy4free'), null)
  assert.equal(builtinPriceFor(''), null)
})

test('prices: the resolver prefers an exact entry over the family fallback', () => {
  const configured = [
    { provider: 'relay', model: 'deepseek-v4.1-flash', input: 9, output: 9 },
    { model: 'deepseek-v4.1-flash-eco', input: 4, output: 4 },
  ]
  const resolve = priceResolver(configured, (provider, model) => builtinPriceFor(model))
  assert.equal(resolve('relay', 'deepseek-v4.1-flash').input, 9, 'a provider-scoped entry wins for that provider')
  assert.equal(resolve('other', 'deepseek-v4.1-flash').input, 0.3, 'it does not leak to another provider')
  assert.equal(resolve('other', 'deepseek-v4.1-flash-eco').input, 4, 'a model-only entry applies everywhere')
  assert.equal(resolve('any', 'deepseek-v4-pro').input, 1.32, 'the fallback fills the rest')
  assert.equal(resolve('any', 'hy4free'), null)
})

test('prices: a partly classified bucket still bills the unclassified remainder', () => {
  // Only events folded after the split existed carry `peak`/`offPeak`; the rest
  // of the day has no window. Billing just the classified part undercharges it.
  const price = { model: 'm', currency: 'USD', input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }
  const cell = (i) => ({ inputTokens: i, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 })
  const bucket = {
    ...cell(1_000_000),
    peak: cell(200_000),
    offPeak: cell(100_000),
  }
  const split = costOfSplit(totalsOf(bucket), price, 0.5)
  assert.equal(split.method, 'partial')
  assert.equal(split.classifiedShare, 0.3)
  // 200k peak + 100k off-peak at half + 700k remainder at peak = 0.95
  assert.equal(split.amount, 0.95)
  // Fully classified keeps method `split`.
  const full = costOfSplit(totalsOf({ ...cell(300_000), peak: cell(200_000), offPeak: cell(100_000) }), price, 0.5)
  assert.equal(full.method, 'split')
  assert.equal(full.amount, 0.25)
})

test('prices: the breakdown separates the four disjoint buckets and the hit rate', () => {
  const price = { model: 'm', currency: 'USD', input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 }
  const totals = totalsOf({ inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 100_000_000, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 })
  const parts = costBreakdown(totals, price)
  assert.equal(parts.input.amount, 0.3)
  assert.equal(parts.output.amount, 1.2)
  assert.equal(parts.cacheRead.amount, 0.6, '100M cache reads at $0.006/M')
  assert.equal(parts.amount, 2.1)
  assert.ok(Math.abs(parts.cacheHitRate - 100 / 101) < 1e-9, 'hit rate is over billed input (uncached + cache)')
  // No cache reads means a real 0 %, and no billed input means "unknown".
  const noCache = costBreakdown(totalsOf({ inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 }), price)
  assert.equal(noCache.cacheHitRate, 0)
  const empty = costBreakdown(totalsOf({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 }), price)
  assert.equal(empty.cacheHitRate, null)
  assert.equal(costBreakdown(totals, null), null)
})

test('prices: the built-in table matches every spelling of one model family', () => {
  // A prefix (`deepseek/`, `~deepseek/`) and a suffix (`-1017`, `-eco`, `-latest`)
  // are the same published model; an exact-name table would leave most real
  // traffic unpriced.
  for (const id of [
    'deepseek-v4.1-flash',
    'deepseek/deepseek-v4.1-flash',
    'deepseek/deepseek-v4.1-flash-1017',
    'deepseek-v4.1-flash-eco',
    '~deepseek/deepseek-flash-latest',
  ]) {
    const price = builtinPriceFor(id)
    assert.notEqual(price, null, `${id} must match the flash family`)
    assert.equal(price.input, 0.3, `${id} must use the flash input rate`)
  }
  assert.equal(builtinPriceFor('deepseek-v4-pro').output, 3.96, 'the pro family keeps its own rate')
  assert.equal(builtinPriceFor('anthropic/claude-haiku-5.5'), null, 'another vendor is never priced by this table')
})

test('prices: plugin overrides resolve after config and before the table and built-in list', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'acc-price-'))
  const file = path.join(dir, 't.json')
  await writeFile(file, JSON.stringify({
    'deepseek-flash': { input_cost_per_token: 9e-6, output_cost_per_token: 9e-6 },
    'relay-model': { input_cost_per_token: 2e-6, output_cost_per_token: 5e-6 },
  }))
  const table = await loadPriceTable(file)
  const configured = [{ provider: 'relay', model: 'relay-model', input: 1, output: 1 }]
  const overrides = [
    { provider: 'relay', model: 'relay-model', currency: 'USD', input: 99, output: 99 },
    { provider: 'relay', model: 'deepseek-flash', currency: 'USD', input: 3, output: 4 },
    { provider: 'custom', model: 'mystery', currency: 'USD', input: 5, output: 6 },
  ]
  const merged = resolvePrices({ configured, overrides, table, builtin: true })
  const relay = merged.prices.find((entry) => entry.provider === 'relay' && entry.model === 'relay-model')
  assert.equal(relay.origin, 'configured', 'configuration keeps precedence over the plugin override')
  const flash = merged.prices.find((entry) => entry.provider === 'relay' && entry.model === 'deepseek-flash')
  assert.equal(flash.origin, 'overrides', 'the plugin override beats the price table and built-in rate')
  assert.equal(merged.prices.some((entry) => entry.model === 'mystery' && entry.origin === 'overrides'), true)
  assert.deepEqual(merged.counts, { configured: 1, overrides: 2, table: 2, builtin: 1 })
  assert.equal(merged.source, 'mixed')
  const overrideOnly = resolvePrices({ overrides: [overrides[2]] })
  assert.equal(overrideOnly.source, 'override')
  assert.equal(overrideOnly.counts.overrides, 1)
})

test('prices: override validation canonicalises cache defaults and rejects bad units', () => {
  const [entry] = normalizePriceOverrides([{ model: ' m1 ', provider: ' relay ', input: 1, output: 2, offPeak: true, offPeakRatio: 0.5 }])
  assert.deepEqual(entry, { model: 'm1', provider: 'relay', currency: 'USD', input: 1, output: 2, cacheRead: 1, cacheWrite: 1, offPeak: true, offPeakRatio: 0.5 })
  assert.deepEqual(normalizePriceOverrides(undefined), [])
  assert.throws(() => normalizePriceOverrides({}), /数组/)
  assert.throws(() => normalizePriceOverrides([{ model: '', input: 1, output: 1 }]), /model/)
  assert.throws(() => normalizePriceOverrides([{ model: 'm', input: -1, output: 1 }]), /input/)
  assert.throws(() => normalizePriceOverrides([{ model: 'm', input: 1, output: 1, cacheRead: 1e9 }]), /cacheRead/)
  assert.throws(() => normalizePriceOverrides([{ model: 'm', input: 1, output: 1, currency: 'JPY' }]), /currency/)
  assert.throws(() => normalizePriceOverrides([{ model: 'm', input: 1, output: 1, offPeakRatio: 1.5 }]), /offPeakRatio/)
  assert.throws(() => normalizePriceOverrides([{ model: 'm', input: 1, output: 1, extra: true }]), /未知字段/)
  assert.throws(() => normalizePriceOverrides([{ model: 'm', input: 1, output: 1 }, { model: 'm', input: 2, output: 2 }]), /重复/)
})

test('prices: duplicate override for the same provider+model in another currency is rejected', () => {
  assert.throws(() => normalizePriceOverrides([
    { provider: 'relay', model: 'm', currency: 'USD', input: 1, output: 2 },
    { provider: 'relay', model: 'm', currency: 'CNY', input: 10, output: 20 },
  ]), /重复/)
  // Same model on DIFFERENT providers stays allowed.
  const two = normalizePriceOverrides([
    { provider: 'a', model: 'm', input: 1, output: 2 },
    { provider: 'b', model: 'm', input: 3, output: 4 },
  ])
  assert.equal(two.length, 2)
})

test('prices: explicit offPeak:false disables off-peak discount even when offPeakRatio is set', () => {
  assert.equal(offPeakEligible({ model: 'm', input: 1, output: 2, offPeak: false, offPeakRatio: 0.5 }), false)
  assert.equal(offPeakEligible({ model: 'm', input: 1, output: 2, offPeak: true, offPeakRatio: 0.5 }), true)
  assert.equal(offPeakEligible({ model: 'm', input: 1, output: 2, offPeakRatio: 0.5 }), true)
})


test('loadPriceTable: refuses files larger than 20 MiB and /proc,/sys,/dev pseudo-paths', async (t) => {
  const { writeFile: wf } = await import('node:fs/promises')
  const dir = await mkdtemp(path.join(tmpdir(), 'acc-price-big-'))
  t.after(() => import('node:fs/promises').then(({ rm }) => rm(dir, { recursive: true, force: true })))
  const big = path.join(dir, 'big.json')
  // Sparse file of 21 MiB: no memory spent creating it, stat().size > 20 MiB.
  const { open } = await import('node:fs/promises')
  const handle = await open(big, 'w')
  try {
    await handle.truncate(21 * 1024 * 1024)
  } finally {
    await handle.close()
  }
  const res = await loadPriceTable(big)
  assert.equal(res.available, false)
  assert.match(String(res.reason), /上限/)
  for (const p of ['/proc/version', '/sys/kernel', '/dev/null']) {
    const r = await loadPriceTable(p)
    assert.equal(r.available, false)
    assert.match(String(r.reason), /不允许/)
  }
})
