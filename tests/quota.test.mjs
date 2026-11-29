/**
 * Module M (quota) contract: three undocumented subscription endpoints, normalized
 * to one window model, plus the discipline that makes them safe to ship — opt-in
 * configuration (no request at all when unconfigured), credential files read from
 * the peer client's own login, 300 s caching, negative caching on 429/5xx, and
 * stable failure codes instead of estimates.
 *
 * Every test runs against a local HTTP server this file starts; nothing here
 * reaches a real provider, and no test needs a real token.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createQuotaModule from '../lib/modules/m-quota.js'
import { credentialFromDocument, endpointOf, normalizePayload } from '../lib/core/quota.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

/** @param {Record<string, { status?: number, headers?: Record<string, string>, body: unknown }>} routes */
async function startServer(t, routes) {
  const hits = []
  const server = createServer((request, response) => {
    hits.push(`${request.method} ${request.url}`)
    const entry = routes[request.url]
    if (entry === undefined) {
      response.writeHead(404, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: 'no route' }))
      return
    }
    response.writeHead(entry.status ?? 200, { 'Content-Type': 'application/json', ...entry.headers })
    response.end(typeof entry.body === 'string' ? entry.body : JSON.stringify(entry.body))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port
  return { base: `http://127.0.0.1:${port}`, hits, port }
}

/** @param {string} home @param {string} name @param {unknown} document */
async function writeCredential(home, name, document) {
  const dir = path.join(home, name)
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, 'credentials.json')
  await writeFile(file, JSON.stringify(document))
  return file
}

/** @param {object} input */
async function buildQuota(t, input) {
  const home = await makeTempHome(t)
  const config = normalizeConfig(testConfig({
    storageDir: path.join(home, 'acc'),
    quotaProviders: input.providers,
    quotaCacheSeconds: input.cacheSeconds ?? 300,
  }))
  const core = createCore({ ctx: fakeCtx({ services: {} }), config, log: { info() {}, warn() {}, error() {} } })
  const module = createQuotaModule(core)
  return { home, core, module, methods: module.methods }
}

/* -------------------------------------------------------------------------- */
/* Pure mapping                                                               */
/* -------------------------------------------------------------------------- */

test('quota mapping: Anthropic buckets become 5-hour and weekly windows', () => {
  const nowMs = 1_800_000_000_000
  const payload = {
    five_hour: { utilization: 6, resets_at: new Date(nowMs + 3600_000).toISOString() },
    seven_day: { utilization: 35, resets_at: new Date(nowMs + 3 * 86400_000).toISOString() },
    seven_day_opus: null,
    seven_day_sonnet: { utilization: 21, resets_at: new Date(nowMs + 4 * 86400_000).toISOString() },
    extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 12.5, utilization: 12.5 },
  }
  const result = normalizePayload('anthropic-oauth', payload, { nowMs })
  assert.equal(result.ok, true)
  assert.deepEqual(result.windows.map((window) => window.key), ['five_hour', 'seven_day', 'seven_day_sonnet'])
  assert.equal(result.windows[0].windowSeconds, 5 * 3600)
  assert.equal(result.windows[0].usedPercent, 6)
  assert.equal(result.windows[0].resetsInSeconds, 3600)
  assert.equal(result.windows[1].windowSeconds, 7 * 86400)
  assert.equal(result.extraUsage.usedPercent, 12.5)
})

test('quota mapping: Codex windows keep the duration the provider reports', () => {
  const nowMs = 1_800_000_000_000
  const payload = {
    plan_type: 'pro',
    rate_limit: {
      primary_window: { used_percent: 42.5, limit_window_seconds: 18000, reset_after_seconds: 9000, reset_at: nowMs / 1000 + 9000 },
      secondary_window: { used_percent: 12, limit_window_seconds: 604800, reset_after_seconds: 400000, reset_at: nowMs / 1000 + 400000 },
    },
    additional_rate_limits: [
      {
        limit_name: 'spark',
        metered_feature: 'spark',
        rate_limit: {
          primary_window: { used_percent: 61, limit_window_seconds: 18000, reset_after_seconds: 1200, reset_at: nowMs / 1000 + 1200 },
        },
      },
    ],
  }
  const result = normalizePayload('codex-chatgpt', payload, { nowMs })
  assert.equal(result.ok, true)
  assert.equal(result.plan, 'pro')
  assert.equal(result.windows[0].windowSeconds, 18000)
  assert.equal(result.windows[0].usedPercent, 42.5)
  assert.equal(result.windows[0].resetsInSeconds, 9000)
  assert.equal(result.windows[1].windowSeconds, 604800)
  assert.equal(result.windows[2].key, 'extra:spark:primary')
})

test('quota mapping: Zhipu limits map unit+number to hours and days', () => {
  const nowMs = 1_800_000_000_000
  const payload = {
    code: 200,
    msg: 'success',
    data: {
      planName: 'GLM Coding Plan',
      limits: [
        { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 42, currentValue: 5040, usage: 12000, remaining: 6960, nextResetTime: nowMs + 3600_000 },
        { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: 13, currentValue: 7800, usage: 60000, remaining: 52200, nextResetTime: nowMs + 3 * 86400_000 },
        { type: 'TIME_LIMIT', percentage: 5, currentValue: 25, usage: 500, remaining: 475, nextResetTime: nowMs + 86400_000 },
      ],
    },
  }
  const result = normalizePayload('zai-coding-plan', payload, { nowMs })
  assert.equal(result.ok, true)
  assert.equal(result.plan, 'GLM Coding Plan')
  assert.equal(result.windows.length, 2, 'MCP call budget is not a token window')
  assert.equal(result.windows[0].windowSeconds, 5 * 3600)
  assert.equal(result.windows[0].usedPercent, 42)
  assert.equal(result.windows[0].remaining, 6960)
  assert.equal(result.windows[1].windowSeconds, 7 * 86400)
})

test('quota mapping: a payload without any window is reported, never guessed', () => {
  const empty = normalizePayload('anthropic-oauth', { unexpected: true })
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'invalid_response')
})

test('quota credentials: an API-key credentials file is reported as unauthenticated', () => {
  const parsed = credentialFromDocument('anthropic-oauth', { apiKey: 'x' })
  assert.equal(parsed.ok, false)
  assert.match(parsed.detail, /claudeAiOauth/)
  const codexKeyOnly = credentialFromDocument('codex-chatgpt', { OPENAI_API_KEY: 'sk-x' })
  assert.equal(codexKeyOnly.ok, false)
})

test('quota endpoints: the Codex path style follows the base URL', () => {
  assert.equal(endpointOf({ flavor: 'codex-chatgpt' }), 'https://chatgpt.com/backend-api/wham/usage')
  assert.equal(endpointOf({ flavor: 'codex-chatgpt', baseUrl: 'https://api.example.com' }), 'https://api.example.com/api/codex/usage')
  assert.equal(endpointOf({ flavor: 'anthropic-oauth', baseUrl: 'https://api.example.com' }), 'https://api.example.com/api/oauth/usage')
})

/* -------------------------------------------------------------------------- */
/* Module behaviour                                                           */
/* -------------------------------------------------------------------------- */

test('quota.list: without configured providers nothing is requested and the reason is explicit', async (t) => {
  const server = await startServer(t, {})
  const { methods } = await buildQuota(t, { providers: [] })
  const listed = await methods['quota.list']({})
  assert.equal(listed.available, false)
  assert.equal(listed.configured, 0)
  assert.match(listed.reason, /quotaProviders/)
  assert.deepEqual(server.hits, [], 'an unconfigured install stays offline')
  const summary = await methods['quota.summary']({})
  assert.deepEqual(summary, { available: false, configured: 0, ok: 0, failed: 0, cacheSeconds: 300, reason: listed.reason })
})

test('quota.list: Claude windows arrive from the configured endpoint', async (t) => {
  const server = await startServer(t, {
    '/api/oauth/usage': { body: { five_hour: { utilization: 37, resets_at: '2026-04-08T18:59:59Z' }, seven_day: { utilization: 67, resets_at: '2026-04-14T16:59:59Z' } } },
  })
  const home = await makeTempHome(t)
  const credential = await writeCredential(home, 'claude', { claudeAiOauth: { accessToken: 'sk-ant-test-token' } })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'claude', flavor: 'anthropic-oauth', baseUrl: server.base, credentialsPath: credential }],
  })
  const listed = await methods['quota.list']({})
  assert.equal(listed.available, true)
  assert.equal(listed.ok, 1)
  const provider = listed.providers[0]
  assert.equal(provider.status, 'ok')
  assert.equal(provider.windows[0].key, 'five_hour')
  assert.equal(provider.windows[0].usedPercent, 37)
  assert.equal(provider.endpoint, `${server.base}/api/oauth/usage`)
  assert.deepEqual(server.hits, ['GET /api/oauth/usage'])
  // The credential goes out in the header only; it must not appear in the payload.
  assert.equal(JSON.stringify(listed).includes('sk-ant-test-token'), false)
})

test('quota.list: a missing credential file degrades to unauthenticated with a hint', async (t) => {
  const server = await startServer(t, { '/api/oauth/usage': { body: {} } })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'claude', flavor: 'anthropic-oauth', baseUrl: server.base, credentialsPath: '/nonexistent/claude/credentials.json' }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers[0]
  assert.equal(provider.status, 'unauthenticated')
  assert.match(provider.detail, /找不到/)
  assert.deepEqual(server.hits, [], 'no request without a credential')
})

test('quota.list: 401 is reported as unauthenticated, not as zero usage', async (t) => {
  const server = await startServer(t, { '/api/oauth/usage': { status: 401, body: { error: 'unauthorized' } } })
  const home = await makeTempHome(t)
  const credential = await writeCredential(home, 'claude', { claudeAiOauth: { accessToken: 'sk-ant-expired' } })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'claude', flavor: 'anthropic-oauth', baseUrl: server.base, credentialsPath: credential }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers[0]
  assert.equal(provider.status, 'unauthenticated')
  assert.match(provider.detail, /401/)
  assert.deepEqual(provider.windows, [])
})

test('quota caching: a second read hits the cache; force:true asks again; 429 is negative-cached', async (t) => {
  let mode = 'ok'
  const server = await startServer(t, {
    '/api/oauth/usage': { body: { five_hour: { utilization: 1, resets_at: '2026-04-08T18:59:59Z' } } },
  })
  // Swap the route body per request through a tiny wrapper.
  server.hits.length = 0
  const home = await makeTempHome(t)
  const credential = await writeCredential(home, 'claude', { claudeAiOauth: { accessToken: 'sk-ant-cachetest' } })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'claude', flavor: 'anthropic-oauth', baseUrl: server.base, credentialsPath: credential }],
    cacheSeconds: 600,
  })

  const first = await methods['quota.list']({})
  assert.equal(first.providers[0].status, 'ok')
  assert.equal(server.hits.length, 1)
  const second = await methods['quota.list']({})
  assert.equal(second.providers[0].cached, true)
  assert.equal(server.hits.length, 1, 'a cached read must not call again')
  const forced = await methods['quota.list']({ force: true })
  assert.equal(server.hits.length, 2)

  // A 429 with Retry-After must be answered from the negative cache.
  const limited = await startServer(t, { '/api/oauth/usage': { status: 429, headers: { 'Retry-After': '60' }, body: { error: 'slow down' } } })
  const limitedQuota = await buildQuota(t, {
    providers: [{ id: 'claude', flavor: 'anthropic-oauth', baseUrl: limited.base, credentialsPath: credential }],
    cacheSeconds: 600,
  })
  const denied = await limitedQuota.methods['quota.list']({})
  assert.equal(denied.providers[0].status, 'rate_limited')
  assert.equal(limited.hits.length, 1)
  const again = await limitedQuota.methods['quota.list']({})
  assert.equal(again.providers[0].status, 'rate_limited')
  assert.equal(limited.hits.length, 1, 'the negative cache must absorb the retry storm')
  void mode
})

test('quota.list: Zhipu reads its key from the configuration and needs no login file', async (t) => {
  const server = await startServer(t, {
    '/api/monitor/usage/quota/limit': { body: { code: 200, msg: 'success', data: { planName: 'GLM Coding Plan', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 42, currentValue: 5040, usage: 12000, remaining: 6960, nextResetTime: 1_800_003_600_000 }] } } },
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'glm', flavor: 'zai-coding-plan', baseUrl: server.base, apiKey: 'zhipu-test-key' }],
  })
  const listed = await methods['quota.list']({})
  assert.equal(listed.providers[0].status, 'ok')
  assert.equal(listed.providers[0].plan, 'GLM Coding Plan')
  assert.equal(listed.providers[0].windows[0].windowSeconds, 5 * 3600)
  assert.equal(JSON.stringify(listed).includes('zhipu-test-key'), false)
})

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

test('config: quotaProviders validation fails loud on typos', () => {
  const base = { enabled: true, storageDir: '/tmp/acc-quota-config' }
  assert.throws(() => normalizeConfig({ ...base, quotaProviders: [{ id: 'x', flavor: 'claude-max' }] }), /flavor/)
  assert.throws(() => normalizeConfig({ ...base, quotaProviders: [{ id: 'x', flavor: 'anthropic-oauth', token: 'a' }] }), /unknown quotaProviders field/)
  assert.throws(() => normalizeConfig({ ...base, quotaProviders: [{ id: 'a', flavor: 'zai-coding-plan', apiKey: 'k' }, { id: 'a', flavor: 'zai-coding-plan', apiKey: 'k' }] }), /duplicate/)
  assert.throws(() => normalizeConfig({ ...base, quotaProviders: 'claude' }), /must be an array/)
  assert.throws(() => normalizeConfig({ ...base, quotaCacheSeconds: 4000 }), /quotaCacheSeconds/)
  assert.throws(() => normalizeConfig({ ...base, quotaProxy: 'socks5://x' }), /quotaProxy/)
  const ok = normalizeConfig({
    ...base,
    quotaProviders: [
      { id: 'claude', flavor: 'anthropic-oauth' },
      { id: 'glm', flavor: 'zai-coding-plan', apiKeyEnv: 'GLM_KEY' },
    ],
  })
  assert.equal(ok.quotaProviders.length, 2)
  assert.equal(ok.quotaCacheSeconds, 300)
})
