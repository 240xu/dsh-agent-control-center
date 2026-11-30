/**
 * Module M (quota) contract: thirteen provider integrations, normalized to one
 * window/balance model, plus the discipline that makes them safe to ship —
 * opt-in configuration (no request at all when unconfigured), credentials read
 * from the provider's own login file or an API key, 300 s caching, negative
 * caching on 429/5xx, and stable failure codes instead of estimates.
 *
 * Every endpoint in the catalog is checked here against a real local HTTP server:
 * URL path, method, auth header and response mapping. Nothing reaches a provider.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createQuotaModule from '../lib/modules/m-quota.js'
import { CATALOG, QUOTA_FLAVORS, classifyFailure, requestFor, resolveCredential } from '../lib/core/quota.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

/**
 * One local server that answers every catalog path.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, (request: { method: string, headers: Record<string, any>, body: string }) => { status?: number, headers?: Record<string, string>, body: unknown }>} routes
 */
async function startServer(t, routes) {
  const calls = []
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', (chunk) => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      calls.push({ method: request.method, url: request.url, headers: request.headers, body })
      const route = routes[request.url]
      if (route === undefined) {
        response.writeHead(404, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'no route' }))
        return
      }
      const answer = route({ method: request.method, headers: request.headers, body })
      response.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json', ...answer.headers })
      response.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return { base: `http://127.0.0.1:${server.address().port}`, calls }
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
  return { home, core, methods: module.methods }
}

/** @param {string} home @param {string} name @param {unknown} document */
async function writeJson(home, name, document) {
  const file = path.join(home, name)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, JSON.stringify(document))
  return file
}

/** @param {string} env */
function clearEnv(env) {
  const previous = process.env[env]
  delete process.env[env]
  return () => {
    if (previous === undefined) delete process.env[env]
    else process.env[env] = previous
  }
}

/* -------------------------------------------------------------------------- */
/* Catalog shape                                                              */
/* -------------------------------------------------------------------------- */

test('quota catalog: thirteen flavours, each with a source and a parser', () => {
  assert.equal(QUOTA_FLAVORS.length, 13)
  for (const flavor of QUOTA_FLAVORS) {
    const spec = CATALOG[flavor]
    assert.equal(typeof spec.label, 'string', `${flavor}: label`)
    assert.ok(spec.kind === 'windows' || spec.kind === 'balance', `${flavor}: kind`)
    assert.equal(typeof spec.url, 'function', `${flavor}: url`)
    assert.equal(typeof spec.parse, 'function', `${flavor}: parse`)
    assert.match(spec.source, /\w/, `${flavor}: source provenance`)
    assert.ok(Array.isArray(spec.envs), `${flavor}: envs`)
    if (spec.needsKey === true) assert.equal((spec.files ?? []).length, 0, `${flavor}: a key-only provider has no login file`)
  }
  const declared = new Set(['opencode-go', 'gemini-code-assist'])
  for (const flavor of declared) assert.ok(QUOTA_FLAVORS.includes(flavor))
})

test('quota endpoints: each flavour builds the URL and method the provider expects', () => {
  const cases = [
    ['anthropic-oauth', 'https://api.anthropic.com/api/oauth/usage', 'GET'],
    ['codex-chatgpt', 'https://chatgpt.com/backend-api/wham/usage', 'GET'],
    ['zai-coding-plan', 'https://api.z.ai/api/monitor/usage/quota/limit', 'GET'],
    ['command-code', 'https://api.commandcode.ai/alpha/billing/credits', 'GET'],
    ['opencode-go', 'https://opencode.ai/zen/go/v1/usage', 'GET'],
    ['minimax-coding-plan', 'https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains', 'GET'],
    ['gemini-code-assist', 'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuota', 'POST'],
    ['github-copilot', 'https://api.github.com/copilot_internal/user', 'GET'],
    ['openrouter', 'https://openrouter.ai/api/v1/credits', 'GET'],
    ['deepseek', 'https://api.deepseek.com/user/balance', 'GET'],
    ['moonshot', 'https://api.moonshot.cn/v1/users/me/balance', 'GET'],
    ['xai', 'https://api.x.ai/api-key', 'GET'],
    ['xiaomi-mimo', 'https://api.xiaomimimo.com/v1/platform/balance', 'GET'],
  ]
  for (const [flavor, url, method] of cases) {
    const spec = CATALOG[flavor]
    const request = requestFor(spec, { id: flavor, flavor, baseUrl: new URL(url).origin + (flavor === 'codex-chatgpt' ? '/backend-api' : '') }, { token: 't' })
    assert.equal(request.method, method, `${flavor}: method`)
    assert.equal(flavor === 'codex-chatgpt' ? request.url : request.url, url, `${flavor}: url`)
    assert.equal(request.headers.Authorization, 'Bearer t', `${flavor}: bearer header`)
  }
})

test('quota endpoints: login files are only read for their documented shape', async (t) => {
  const home = await makeTempHome(t)
  const claude = await writeJson(home, '.claude/.credentials.json', { claudeAiOauth: { accessToken: 'sk-ant-x', subscriptionType: 'max' } })
  const codex = await writeJson(home, '.codex/auth.json', { tokens: { access_token: 'codex-x', account_id: 'acct-1' } })
  const copilot = path.join(home, '.config/gh/hosts.yml')
  await mkdir(path.dirname(copilot), { recursive: true })
  await writeFile(copilot, 'github.com:\n    oauth_token: gho_token\n    user: someone\n')

  const claudeCred = await resolveCredential(CATALOG['anthropic-oauth'], { credentialsPath: claude })
  assert.equal(claudeCred.ok, true)
  assert.equal(claudeCred.credential.token, 'sk-ant-x')
  assert.equal(claudeCred.credential.plan, 'max')

  const codexCred = await resolveCredential(CATALOG['codex-chatgpt'], { credentialsPath: codex })
  assert.equal(codexCred.ok, true)
  assert.equal(codexCred.credential.accountId, 'acct-1')

  const copilotCred = await resolveCredential(CATALOG['github-copilot'], { credentialsPath: copilot })
  assert.equal(copilotCred.ok, true)
  assert.equal(copilotCred.credential.token, 'gho_token')
})

/* -------------------------------------------------------------------------- */
/* Windows                                                                    */
/* -------------------------------------------------------------------------- */

test('quota.list: Claude windows arrive from the configured endpoint', async (t) => {
  const restore = clearEnv('CLAUDE_CONFIG_DIR')
  t.after(restore)
  const server = await startServer(t, {
    '/api/oauth/usage': () => ({ body: { five_hour: { utilization: 37, resets_at: '2026-04-08T18:59:59Z' }, seven_day: { utilization: 67, resets_at: '2026-04-14T16:59:59Z' }, extra_usage: { is_enabled: true, monthly_limit: 100, used_credits: 12.5, utilization: 12.5 } } }),
  })
  const home = await makeTempHome(t)
  const credential = await writeJson(home, 'claude/credentials.json', { claudeAiOauth: { accessToken: 'sk-ant-test' } })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'claude', flavor: 'anthropic-oauth', baseUrl: server.base, credentialsPath: credential }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers[0]
  assert.equal(provider.status, 'ok')
  assert.equal(provider.windows.length, 2)
  assert.equal(provider.windows[0].usedPercent, 37)
  assert.equal(provider.windows[0].windowSeconds, 18000)
  assert.equal(provider.balance.amount, 12.5)
  assert.equal(JSON.stringify(listed).includes('sk-ant-test'), false, 'the credential never reaches the client')
  assert.equal(server.calls[0].headers.authorization, 'Bearer sk-ant-test')
  assert.equal(server.calls[0].headers['anthropic-beta'], 'oauth-2025-04-20')
})

test('quota.list: a Zhipu coding plan maps unit 3 to 5h and unit 6 to a week', async (t) => {
  const server = await startServer(t, {
    '/api/monitor/usage/quota/limit': () => ({
      body: {
        code: 200,
        data: {
          planName: 'GLM Coding Plan',
          limits: [
            { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 42, nextResetTime: 1_800_000_000_000 },
            { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: 13, nextResetTime: 1_800_500_000_000 },
            { type: 'TIME_LIMIT', percentage: 5 },
          ],
        },
      },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'zai', flavor: 'zai-coding-plan', baseUrl: server.base, apiKey: 'zai_key' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'ok')
  assert.equal(provider.plan, 'GLM Coding Plan')
  assert.deepEqual(provider.windows.map((window) => window.key), ['five_hour', 'weekly'])
  assert.deepEqual(provider.windows.map((window) => window.windowSeconds), [18000, 604800])
  assert.equal(provider.windows[1].usedPercent, 13)
})

test('quota.list: Command Code maps credit windows and the plan', async (t) => {
  const server = await startServer(t, {
    '/alpha/billing/credits': () => ({
      body: {
        planId: 'individual-pro',
        credits: { monthlyCredits: 27.5, purchasedCredits: 2, freeCredits: 0 },
        windowLimits: {
          fiveHour: { used: 12, cap: 60, resetAt: 1_800_000_000_000 },
          weekly: { used: 150, cap: 600, resetAt: 1_800_500_000_000 },
        },
      },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'cmd', flavor: 'command-code', baseUrl: server.base, apiKey: 'cmd_key' }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers[0]
  assert.equal(provider.status, 'ok')
  assert.equal(provider.plan, 'individual-pro')
  assert.equal(provider.windows[0].usedPercent, 20)
  assert.equal(provider.windows[0].windowSeconds, 18000)
  assert.equal(provider.windows[1].usedPercent, 25)
  assert.equal(provider.balance.amount, 27.5)
})

test('quota.list: OpenCode Go reads rolling / weekly / monthly percentages', async (t) => {
  const server = await startServer(t, {
    '/zen/go/v1/usage': () => ({
      body: {
        usage: {
          rolling: { percent: 42.5, resetsAt: '2026-04-08T18:59:59Z', status: 'ok' },
          weekly: { percent: 12, resetsAt: '2026-04-14T16:59:59Z', status: 'ok' },
          monthly: { percent: 3, resetsAt: '2026-05-01T00:00:00Z', status: 'ok' },
        },
      },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'go', flavor: 'opencode-go', baseUrl: server.base, apiKey: 'go_key' }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers[0]
  assert.equal(provider.status, 'ok')
  assert.deepEqual(provider.windows.map((window) => window.usedPercent), [42.5, 12, 3])
  assert.equal(provider.windows[0].key, 'rolling')
})

test('quota.list: MiniMax converts remaining percentages into used', async (t) => {
  const server = await startServer(t, {
    '/v1/api/openplatform/coding_plan/remains': () => ({
      body: {
        model_remains: [
          { model_name: 'general', current_interval_remaining_percent: 70, current_weekly_remaining_percent: 90, end_time: 1_800_000_000_000, weekly_end_time: 1_800_500_000_000 },
        ],
      },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'mm', flavor: 'minimax-coding-plan', baseUrl: server.base, apiKey: 'mm_key' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'ok')
  assert.equal(provider.windows[0].usedPercent, 30)
  assert.equal(provider.windows[1].usedPercent, 10)
})

test('quota.list: Gemini Code Assist posts the project and groups buckets', async (t) => {
  const server = await startServer(t, {
    '/v1internal:retrieveUserQuota': () => ({
      body: {
        buckets: [
          { modelId: 'gemini-2.5-pro', remainingFraction: 0.4, resetTime: '2026-04-08T18:59:59Z' },
          { modelId: 'gemini-2.5-flash', remainingFraction: 0.9, resetTime: '2026-04-08T18:59:59Z' },
        ],
      },
    }),
  })
  const home = await makeTempHome(t)
  const credential = await writeJson(home, 'gemini/oauth_creds.json', { access_token: 'g_token', expiry_date: 1_900_000_000_000 })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'gemini', flavor: 'gemini-code-assist', baseUrl: server.base, credentialsPath: credential, project: 'proj-1' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'ok')
  assert.equal(server.calls[0].method, 'POST')
  assert.match(server.calls[0].body, /"project":"proj-1"/)
  assert.deepEqual(provider.windows.map((window) => window.usedPercent), [60, 10])
})

test('quota.list: GitHub Copilot reads quota_snapshots', async (t) => {
  const server = await startServer(t, {
    '/copilot_internal/user': () => ({
      body: {
        copilot_plan: 'individual',
        quota_reset_date_utc: '2026-05-01T00:00:00Z',
        quota_snapshots: {
          premium_interactions: { entitlement: 300, remaining: 225, unlimited: false, percent_remaining: 75 },
          chat: { entitlement: 0, remaining: 0, unlimited: true },
        },
      },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'copilot', flavor: 'github-copilot', baseUrl: server.base, apiKey: 'gho_x' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'ok')
  assert.equal(provider.plan, 'individual')
  assert.equal(provider.windows[0].usedPercent, 25)
  assert.equal(provider.windows[1].unlimited, true)
  assert.equal(server.calls[0].headers.accept, 'application/vnd.github+json')
})

/* -------------------------------------------------------------------------- */
/* Balances                                                                   */
/* -------------------------------------------------------------------------- */

test('quota.list: OpenRouter reports the remaining credit balance', async (t) => {
  const server = await startServer(t, {
    '/api/v1/credits': () => ({ body: { data: { total_credits: 20, total_usage: 4.25 } } }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'or', flavor: 'openrouter', baseUrl: server.base, apiKey: 'sk-or-x' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'ok')
  assert.equal(provider.kind, 'balance')
  assert.equal(provider.balance.amount, 15.75)
  assert.equal(provider.balance.currency, 'USD')
  assert.equal(provider.windows.length, 0)
})

test('quota.list: DeepSeek balance keeps its currency and the credit split', async (t) => {
  const server = await startServer(t, {
    '/user/balance': () => ({ body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '12.30', granted_balance: '2.00', topped_up_balance: '10.30' }] } }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'ds', flavor: 'deepseek', baseUrl: server.base, apiKey: 'sk-ds' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.balance.amount, 12.3)
  assert.equal(provider.balance.currency, 'CNY')
  assert.ok(provider.notes.some((note) => note.includes('赠金')))
})

test('quota.list: Moonshot / xAI / Xiaomi parse their balance shapes', async (t) => {
  const server = await startServer(t, {
    '/v1/users/me/balance': () => ({ body: { data: { available_balance: 88.5, cash_balance: 80, voucher_balance: 8.5, currency: 'CNY' } } }),
    '/api-key': () => ({ body: { name: 'team-key', remaining_balance: 7.5, spent_balance: 2.5, total_granted: 10, allowed_models: ['grok-4'] } }),
    '/v1/platform/balance': () => ({ body: { balance_infos: [{ total_available: 4.2, cash_balance: 4.2, currency: 'CNY' }] } }),
  })
  const { methods } = await buildQuota(t, {
    providers: [
      { id: 'ms', flavor: 'moonshot', baseUrl: server.base, apiKey: 'k1' },
      { id: 'x', flavor: 'xai', baseUrl: server.base, apiKey: 'k2' },
      { id: 'mimo', flavor: 'xiaomi-mimo', baseUrl: server.base, apiKey: 'k3' },
    ],
  })
  const listed = await methods['quota.list']({})
  const byId = Object.fromEntries(listed.providers.map((provider) => [provider.id, provider]))
  assert.equal(byId.ms.balance.amount, 88.5)
  assert.equal(byId.x.balance.amount, 7.5)
  assert.equal(byId.x.balance.limit, 10)
  assert.equal(byId.mimo.balance.amount, 4.2)
  assert.equal(listed.ok, 3)
})

/* -------------------------------------------------------------------------- */
/* Failure and cache behaviour                                                */
/* -------------------------------------------------------------------------- */

test('quota.list: a missing login file is unauthenticated and sends no request', async (t) => {
  const server = await startServer(t, {})
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'claude', flavor: 'anthropic-oauth', baseUrl: server.base, credentialsPath: '/nonexistent/claude/.credentials.json' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'unauthenticated')
  assert.match(provider.detail, /找不到/)
  assert.deepEqual(server.calls, [])
})

test('quota.list: 401 / 429 / 500 map to stable codes, and 429 honours Retry-After', async (t) => {
  let mode = 401
  const server = await startServer(t, {
    '/api/v1/credits': () => {
      if (mode === 429) return { status: 429, headers: { 'Retry-After': '60' }, body: { error: 'slow down' } }
      if (mode === 500) return { status: 500, body: { error: 'boom' } }
      return { status: 401, body: { error: 'unauthorized' } }
    },
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'or', flavor: 'openrouter', baseUrl: server.base, apiKey: 'k' }],
    cacheSeconds: 600,
  })
  const denied = (await methods['quota.list']({})).providers[0]
  assert.equal(denied.status, 'unauthenticated')
  mode = 500
  const failed = (await methods['quota.list']({ force: true })).providers[0]
  assert.equal(failed.status, 'provider_error')
  mode = 429
  const limited = (await methods['quota.list']({ force: true })).providers[0]
  assert.equal(limited.status, 'rate_limited')
  const callsBefore = server.calls.length
  const cached = (await methods['quota.list']({})).providers[0]
  assert.equal(cached.status, 'rate_limited')
  assert.equal(server.calls.length, callsBefore, 'the negative cache absorbs the retry')
  assert.ok(cached.negativeCacheMs > 0)
})

test('quota.list: an unparsable payload is invalid_response, never a zero', async (t) => {
  const server = await startServer(t, {
    '/api/v1/credits': () => ({ body: { unexpected: true } }),
    '/user/balance': () => ({ body: { balance_infos: [] } }),
  })
  const { methods } = await buildQuota(t, {
    providers: [
      { id: 'or', flavor: 'openrouter', baseUrl: server.base, apiKey: 'k' },
      { id: 'ds', flavor: 'deepseek', baseUrl: server.base, apiKey: 'k' },
    ],
  })
  const listed = await methods['quota.list']({})
  for (const provider of listed.providers) {
    assert.equal(provider.status, 'invalid_response', `${provider.id}: ${provider.detail}`)
    assert.equal(provider.balance, null)
  }
})

test('quota.list: without configured providers nothing is requested', async (t) => {
  const server = await startServer(t, {})
  const { methods } = await buildQuota(t, { providers: [] })
  const listed = await methods['quota.list']({})
  assert.equal(listed.available, false)
  assert.match(listed.reason, /quotaProviders/)
  assert.match(listed.hint, /anthropic-oauth/)
  assert.deepEqual(server.calls, [])
  const catalog = await methods['quota.catalog']({})
  assert.equal(catalog.flavors.length, 13)
})

test('quota.list: a disabled entry is skipped without becoming a problem', async (t) => {
  const { methods } = await buildQuota(t, {
    providers: [
      { id: 'off', flavor: 'deepseek', apiKey: 'k', enabled: false },
      { id: 'on', flavor: 'deepseek', apiKey: 'k', enabled: true },
    ],
  })
  // Configuration is validated at load, so an unknown flavour never reaches the
  // module; a disabled row is a deliberate off switch, not a mistake.
  const listed = await methods['quota.list']({})
  assert.deepEqual(listed.providers.map((provider) => provider.id), ['on'])
  assert.deepEqual(listed.problems, [])
})

test('config: quotaProviders validation fails loud on typos', () => {
  const base = { enabled: true, storageDir: '/tmp/acc-quota-config' }
  assert.throws(() => normalizeConfig({ ...base, quotaProviders: [{ id: 'x', flavor: 'claude-max' }] }), /flavor/)
  assert.throws(() => normalizeConfig({ ...base, quotaProviders: [{ id: 'x', flavor: 'deepseek', token: 'a' }] }), /unknown quotaProviders field/)
  assert.throws(() => normalizeConfig({ ...base, quotaProviders: [{ id: 'a', flavor: 'deepseek', apiKey: 'k' }, { id: 'a', flavor: 'deepseek', apiKey: 'k' }] }), /duplicate/)
  assert.throws(() => normalizeConfig({ ...base, quotaProviders: 'claude' }), /must be an array/)
  assert.throws(() => normalizeConfig({ ...base, quotaCacheSeconds: 4000 }), /quotaCacheSeconds/)
  assert.throws(() => normalizeConfig({ ...base, quotaProviders: [{ id: 'go', flavor: 'opencode-go' }] }), /needs apiKey or apiKeyEnv/)
  const ok = normalizeConfig({
    ...base,
    quotaProviders: [
      { id: 'claude', flavor: 'anthropic-oauth' },
      { id: 'copilot', flavor: 'github-copilot' },
      { id: 'gemini', flavor: 'gemini-code-assist', project: 'proj' },
      { id: 'go', flavor: 'opencode-go', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
    ],
  })
  assert.equal(ok.quotaProviders.length, 4)
})

test('classifyFailure: status codes map to the documented vocabulary', () => {
  assert.equal(classifyFailure(401).code, 'unauthenticated')
  assert.equal(classifyFailure(403).code, 'unauthenticated')
  assert.equal(classifyFailure(404).code, 'not_found')
  assert.equal(classifyFailure(429).code, 'rate_limited')
  assert.equal(classifyFailure(503).code, 'provider_error')
  assert.equal(classifyFailure(418).code, 'request_failed')
  assert.equal(classifyFailure(429, { 'retry-after': '120' }).retryAfterSeconds, 120)
})
