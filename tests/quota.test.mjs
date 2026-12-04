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
import { createServer, request as httpRequest } from 'node:http'
import { Socket } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createQuotaModule from '../lib/modules/m-quota.js'
import { CATALOG, QUOTA_FLAVORS, classifyFailure, requestFor, resolveCredential } from '../lib/core/quota.js'
import { connectOptionsFor, connectViaProxy, getJson } from '../lib/core/quota-http.js'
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
    // Detection is its own test surface; these cases assert exact provider sets.
    quotaAutoDetect: input.autoDetect === true,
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

test('quota catalog: every flavour carries a source and a parser', () => {
  assert.equal(QUOTA_FLAVORS.length, 19)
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
  assert.equal(catalog.flavors.length, 19)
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

/* -------------------------------------------------------------------------- */
/* Outbound transport                                                         */
/* -------------------------------------------------------------------------- */

test('quota transport: CONNECT uses the authority form, not a placeholder path', () => {
  // Regression: `path` used to be a literal placeholder, so every proxy received
  // `CONNECT ignored HTTP/1.1` and refused the tunnel.
  const options = connectOptionsFor('https://api.example.com/v1/x', 'http://proxy.local:8080', 5000)
  assert.equal(options.ok, true)
  assert.equal(options.value.path, 'api.example.com:443')
  assert.equal(options.value.host, 'proxy.local')
  assert.equal(options.value.port, 8080)
  assert.equal(options.value.headers.Host, 'api.example.com:443')
  assert.equal(options.value.agent, false)

  const withPort = connectOptionsFor('https://api.example.com:8443/x', 'http://proxy.local:3128', 5000)
  assert.equal(withPort.value.path, 'api.example.com:8443')

  const authenticated = connectOptionsFor('https://a.example.com/x', 'http://u:p@proxy.local:8080', 5000)
  assert.equal(authenticated.value.headers['Proxy-Authorization'], `Basic ${Buffer.from('u:p').toString('base64')}`)

  const badProxy = connectOptionsFor('https://a.example.com/x', 'socks5://proxy.local:1080', 5000)
  assert.equal(badProxy.ok, false)
  assert.match(badProxy.detail, /不受支持/)
})

test('quota transport: a configured proxy is used for plain HTTP and POSTs carry Content-Length', async (t) => {
  const seen = []
  const target = await startServer(t, {
    '/plain': () => ({ body: { via: 'target' } }),
    '/post': () => ({ body: { ok: true } }),
  })
  const proxy = createServer((request, response) => {
    seen.push({ url: request.url, method: request.method, host: request.headers.host, length: request.headers['content-length'] })
    // Absolute-URI proxy: forward to the real target and relay the answer.
    const upstream = httpRequest(
      { host: '127.0.0.1', port: new URL(target.base).port, path: new URL(request.url).pathname, method: request.method, headers: request.headers },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers)
        answer.pipe(response)
      },
    )
    upstream.on('error', () => {
      response.writeHead(502)
      response.end()
    })
    request.pipe(upstream)
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => proxy.close())
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`

  const plain = await getJson(`${target.base}/plain`, { proxy: { http: proxyUrl } })
  assert.equal(plain.status, 200)
  assert.equal(JSON.parse(plain.body).via, 'target')
  assert.equal(seen[0].url, `${target.base}/plain`, 'the proxy receives the absolute URI')
  assert.equal(seen[0].host, new URL(target.base).host)

  await getJson(`${target.base}/post`, { method: 'POST', body: '{"a":1}', proxy: { http: proxyUrl } })
  assert.equal(seen[1].method, 'POST')
  assert.equal(seen[1].length, '7')
})

test('quota.list: a configuration edit invalidates the cache immediately', async (t) => {
  const a = await startServer(t, { '/api/v1/credits': () => ({ body: { data: { total_credits: 10, total_usage: 1 } } }) })
  const b = await startServer(t, { '/api/v1/credits': () => ({ body: { data: { total_credits: 99, total_usage: 9 } } }) })
  const home = await makeTempHome(t)
  const configA = normalizeConfig(testConfig({
    storageDir: path.join(home, 'acc'),
    quotaProviders: [{ id: 'or', flavor: 'openrouter', baseUrl: a.base, apiKey: 'k' }],
    quotaCacheSeconds: 600,
  }))
  const coreA = createCore({ ctx: fakeCtx({ services: {} }), config: configA, log: { info() {}, warn() {}, error() {} } })
  const moduleA = createQuotaModule(coreA)
  assert.equal((await moduleA.methods['quota.list']({})).providers[0].balance.amount, 9)

  // Same provider id, different endpoint: the cached answer must not survive.
  const configB = normalizeConfig(testConfig({
    storageDir: path.join(home, 'acc'),
    quotaProviders: [{ id: 'or', flavor: 'openrouter', baseUrl: b.base, apiKey: 'k' }],
    quotaCacheSeconds: 600,
  }))
  const coreB = createCore({ ctx: fakeCtx({ services: {} }), config: configB, log: { info() {}, warn() {}, error() {} } })
  const moduleB = createQuotaModule(coreB)
  assert.equal((await moduleB.methods['quota.list']({})).providers[0].balance.amount, 90)
})

test('quota transport: a real CONNECT tunnel opens and the tunneled socket is usable', async (t) => {
  // End-to-end regression for the placeholder request line: the proxy now sees
  // `CONNECT host:443 HTTP/1.1` and the returned socket can carry bytes.
  const seen = []
  const proxy = createServer()
  proxy.on('connect', (request, socket, head) => {
    seen.push({ line: `${request.method} ${request.url}`, host: request.headers.host })
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    // Extra bytes the proxy already buffered must be delivered to the caller.
    socket.write('HELLO')
    if (head.length > 0) seen.push({ head: head.toString() })
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => proxy.close())
  const socket = await connectViaProxy('https://example.com/v1/x', `http://127.0.0.1:${proxy.address().port}`, 3000)
  t.after(() => socket.destroy())
  assert.deepEqual(seen[0], { line: 'CONNECT example.com:443', host: 'example.com:443' })
  const chunk = await new Promise((resolve) => socket.once('data', (data) => resolve(data.toString())))
  assert.equal(chunk, 'HELLO', 'bytes sent with the 200 response reach the caller')
})

test('quota transport: an https endpoint through a CONNECT proxy reaches the server', async (t) => {
  // The bug this covers: `quotaProxy` was accepted by config but every https probe
  // failed, because the tunnel request line was a placeholder and a dangling
  // reference threw before the request was even sent.
  const { createServer: createTlsServer } = await import('node:https')
  const { execFileSync } = await import('node:child_process')
  const { mkdtemp, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dir = await mkdtemp(path.join(tmpdir(), 'acc-tls-'))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' })
  const tls = createTlsServer({ key: await readFile(path.join(dir, 'key.pem')), cert: await readFile(path.join(dir, 'cert.pem')) }, (request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ tunneled: true, path: request.url }))
  })
  await new Promise((resolve) => tls.listen(0, '127.0.0.1', resolve))
  t.after(() => tls.close())
  const tlsPort = tls.address().port
  const connectLines = []
  const proxy = createServer()
  proxy.on('connect', (request, socket) => {
    connectLines.push(request.url)
    const upstream = new Socket()
    upstream.connect(tlsPort, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      socket.pipe(upstream).pipe(socket)
    })
    upstream.on('error', () => socket.destroy())
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  t.after(() => proxy.close())
  // A self-signed certificate is the point here: the tunnel, not the CA chain, is
  // under test, so trust is disabled for this local host only.
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous
  })
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`
  // A single configured URL is used for every scheme (see proxyFor).
  const answer = await getJson(`https://127.0.0.1:${tlsPort}/probe?x=1`, { proxy: { http: proxyUrl } })
  assert.equal(answer.status, 200)
  assert.deepEqual(JSON.parse(answer.body), { tunneled: true, path: '/probe?x=1' })
  assert.deepEqual(connectLines, [`127.0.0.1:${tlsPort}`])
})

test('quota.list: OpenDesign reads its daemon and maps design-plan windows', async (t) => {
  const daemon = await startServer(t, {
    '/api/integrations/vela/status': () => ({
      body: { loggedIn: true, profile: 'prod', account: { plan: 'go', balanceUsd: '1.0000' } },
    }),
    '/api/workspace/directory': () => ({ body: { items: [{ isDefault: true, workspaceId: 'ws-1' }], activeWorkspaceId: 'ws-1' } }),
    '/api/workspace/billing?scope=workspace&workspaceId=ws-1': () => ({
      body: {
        summary: { membershipTier: 'go', totalAvailableCredits: 10000, balanceUsd: '1.0000', subscriptionStatus: 'active' },
        workspaceSnapshot: {
          designPlanWindows: [
            { kind: '5h', windowStart: '2026-11-30T04:45:31.000Z', resetsAt: '2026-11-30T09:45:31.000Z', remainingCredits: '37520', limitCredits: '50000' },
            { kind: '7d', windowStart: '2026-11-29T03:45:31.000Z', resetsAt: '2026-12-06T03:45:31.000Z', remainingCredits: '48153', limitCredits: '150000' },
          ],
        },
      },
    }),
  })
  // The portal advertises the daemon; a single base URL is all the config needs.
  const portal = await startServer(t, {
    '/api/mcp/install-info': () => ({ body: { daemonUrl: daemon.base } }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'od', flavor: 'opendesign-vela', baseUrl: portal.base }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers[0]
  assert.equal(provider.status, 'ok', provider.detail)
  assert.equal(provider.plan, 'go')
  assert.deepEqual(provider.windows.map((window) => window.key), ['five_hour', 'weekly'])
  assert.equal(provider.windows[0].usedPercent, 25)
  assert.equal(provider.windows[1].usedPercent, 67.9)
  assert.equal(provider.balance.amount, 1)
  assert.equal(provider.balance.currency, 'USD')
  // No credential, and none invented: nothing is sent as Authorization.
  for (const call of [...daemon.calls, ...portal.calls]) {
    assert.equal(call.headers.authorization, undefined, 'the local daemon needs no token')
  }
  assert.equal(listed.ok, 1)
})

test('quota.list: OpenDesign reports a signed-out daemon as unauthenticated', async (t) => {
  const daemon = await startServer(t, {
    '/api/integrations/vela/status': () => ({ body: { loggedIn: false, account: null } }),
    '/api/workspace/directory': () => ({ body: { activeWorkspaceId: 'ws-1' } }),
    '/api/workspace/billing?scope=workspace&workspaceId=ws-1': () => ({ body: { summary: {}, workspaceSnapshot: null } }),
  })
  const portal = await startServer(t, { '/api/mcp/install-info': () => ({ body: { daemonUrl: daemon.base } }) })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'od', flavor: 'opendesign-vela', baseUrl: portal.base }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'unauthenticated')
  assert.match(provider.detail, /未登录 Vela/)
})

test('quota.list: Sub2API returns wallet, key quota and rolling windows in one request', async (t) => {
  const server = await startServer(t, {
    '/v1/usage': () => ({
      body: {
        mode: 'quota_limited',
        quota: { limit: 20, used: 4.5, remaining: 15.5, unit: 'USD' },
        rate_limits: [{ window: '5h', used: 30, limit: 60, reset_at: '2026-11-30T18:00:00Z' }],
        usage: { today: 1.25 },
      },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'relay', flavor: 'sub2api', baseUrl: server.base, apiKey: 'sk-relay' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'ok', provider.detail)
  assert.equal(provider.balance.amount, 15.5)
  assert.deepEqual(provider.windows.map((window) => window.key), ['key_quota', 'five_hour'])
  assert.equal(provider.windows[0].usedPercent, 22.5)
  assert.equal(provider.windows[1].usedPercent, 50)
  assert.ok(provider.notes.some((note) => note.includes('今日用量')))
})

test('quota.list: Sub2API shared-group tiers skip a null cap instead of showing 0', async (t) => {
  const server = await startServer(t, {
    '/v1/usage': () => ({
      body: {
        mode: 'unrestricted',
        subscription: { daily_limit_usd: 5, daily_usage_usd: 1, weekly_limit_usd: null, weekly_usage_usd: 2, monthly_limit_usd: 60, monthly_usage_usd: 6 },
      },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'relay', flavor: 'sub2api', baseUrl: server.base, apiKey: 'sk-relay' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'ok', provider.detail)
  assert.deepEqual(provider.windows.map((window) => window.key), ['daily', 'monthly'])
  assert.deepEqual(provider.windows.map((window) => window.usedPercent), [20, 10])
})

test('quota.list: Sub2API authentication errors are unauthenticated, not invalid_response', async (t) => {
  const server = await startServer(t, {
    '/v1/usage': () => ({ body: { error: { type: 'authentication_error', message: 'invalid key' } } }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'relay', flavor: 'sub2api', baseUrl: server.base, apiKey: 'sk-bad' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'unauthenticated')
})

test('quota.list: New-API divides quota units and never treats quota as the total', async (t) => {
  const server = await startServer(t, {
    '/api/user/self': () => ({
      body: { success: true, data: { username: 'someone', group: 'default', quota: 2500000, used_quota: 500000, quota_per_unit: 500000 } },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'np', flavor: 'new-api', baseUrl: server.base, apiKey: 'panel-token' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'ok', provider.detail)
  assert.equal(provider.balance.amount, 5)
  assert.equal(provider.balance.used, 1)
  assert.equal(provider.balance.limit, 6)
  assert.equal(provider.balance.currency, 'USD')
  assert.equal(provider.plan, 'default')
})

test('quota.list: New-API keeps native units when the site bills in another display type', async (t) => {
  const server = await startServer(t, {
    '/api/user/self': () => ({
      body: { success: true, data: { quota: 12345, used_quota: 55, quota_per_unit: 500000, quota_display_type: 'CNY' } },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'np', flavor: 'new-api', baseUrl: server.base, apiKey: 'panel-token' }],
  })
  const provider = (await methods['quota.list']({})).providers[0]
  assert.equal(provider.status, 'ok', provider.detail)
  assert.equal(provider.balance.amount, 12345)
  assert.equal(provider.balance.currency, 'native')
  assert.ok(provider.notes.some((note) => note.includes('CNY')))
})

/* -------------------------------------------------------------------------- */
/* Auto-detection                                                             */
/* -------------------------------------------------------------------------- */

test('quota detect: composition providers are classified by host and reference', async (t) => {
  const { parseProviderBlocks, classifyProvider } = await import('../lib/core/quota-detect.js')
  const text = [
    '      providers:',
    '        zen:',
    '          apiKeyEnv: ZEN_API_KEY',
    '          baseURL: https://opencode.ai/v1',
    '          models:',
    '            - id: m1',
    '        glm:',
    '          apiKeyEnv: ZAI_API_KEY',
    '        deep:',
    '          apiKeyEnv: DEEPSEEK_API_KEY',
    '          baseURL: https://api.deepseek.com/v1',
    '        od:',
    '          apiKeyEnv: MYOPENDESIGN_API_KEY',
    '          baseURL: https://amr-link.open-design.ai/v1',
    '        relay:',
    '          apiKeyEnv: RELAY_API_KEY',
    '          baseURL: https://relay.internal.example/v1',
    '        inline:',
    '          apiKey: sk-inline-should-not-be-read',
    '      other:',
    '        ignored: true',
  ].join('\n')
  const parsed = parseProviderBlocks(text)
  assert.deepEqual(parsed.map((entry) => entry.name), ['zen', 'glm', 'deep', 'od', 'relay', 'inline'])
  assert.equal(parsed.find((entry) => entry.name === 'deep').baseURL, 'https://api.deepseek.com/v1')
  assert.equal(parsed.find((entry) => entry.name === 'inline').hasInlineKey, true)

  assert.equal(classifyProvider(parsed[0]).flavor, 'opencode-go')
  assert.equal(classifyProvider(parsed[1]).flavor, 'zai-coding-plan', 'the reference decides when the endpoint is default')
  assert.equal(classifyProvider(parsed[2]).flavor, 'deepseek')
  // The AMR gateway is daemon-backed, not a bare skip: the daemon is its quota source.
  assert.equal(classifyProvider(parsed[3]).daemonFlavor, 'opendesign-vela')
  assert.match(classifyProvider(parsed[4]).unknown, /未识别的端点/)
})

test('quota detect: an unknown relay is fingerprinted as sub2api or new-api', async (t) => {
  const relay = await startServer(t, {
    '/v1/usage': () => ({ body: { mode: 'quota_limited', quota: { limit: 10, used: 1, remaining: 9 } } }),
    '/api/user/self': () => ({ body: { success: false } }),
  })
  const home = await makeTempHome(t)
  await mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), [
    '      providers:',
    '        relay:',
    '          apiKeyEnv: RELAY_API_KEY',
    `          baseURL: ${relay.base}`,
  ].join('\n'))
  const credentials = { resolve: async (ref) => (ref === 'RELAY_API_KEY' ? { value: 'sk-relay' } : undefined) }
  // The profile composition is read from $DSH_HOME; isolate it to this fixture.
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const config = normalizeConfig(testConfig({
    storageDir: path.join(home, 'acc'),
    quotaProviders: [],
    quotaAutoDetect: true,
  }))
  const ctx = fakeCtx({ services: { credentials } })
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  const module = createQuotaModule(core)
  const listed = await module.methods['quota.list']({})
  assert.equal(listed.available, true)
  const provider = listed.providers.find((entry) => entry.id === 'auto-relay')
  assert.ok(provider, `detected providers: ${listed.providers.map((entry) => entry.id).join(',')}`)
  assert.equal(provider.flavor, 'sub2api')
  assert.equal(provider.detected, true)
  assert.equal(provider.credentialRef, 'RELAY_API_KEY')
  assert.equal(provider.status, 'ok')
  assert.equal(provider.balance.amount, 9)
  assert.equal(JSON.stringify(listed).includes('sk-relay'), false, 'the resolved key never reaches the client')
})

test('quota detect: explicit configuration wins and detection can be switched off', async (t) => {
  const server = await startServer(t, { '/v1/usage': () => ({ body: { mode: 'quota_limited', quota: { limit: 10, used: 1, remaining: 9 } } }) })
  const home = await makeTempHome(t)
  await mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), [
    '      providers:',
    '        relay:',
    '          apiKeyEnv: RELAY_API_KEY',
    `          baseURL: ${server.base}`,
  ].join('\n'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const credentials = { resolve: async (ref) => (ref === 'RELAY_API_KEY' ? { value: 'sk-relay' } : undefined) }

  // Explicit row for the same flavour+endpoint: the detected duplicate is dropped.
  const explicitConfig = normalizeConfig(testConfig({
    storageDir: path.join(home, 'acc'),
    quotaProviders: [{ id: 'mine', flavor: 'sub2api', baseUrl: server.base, apiKey: 'sk-explicit' }],
    quotaAutoDetect: true,
  }))
  const explicitCore = createCore({ ctx: fakeCtx({ services: { credentials } }), config: explicitConfig, log: { info() {}, warn() {}, error() {} } })
  const explicitList = await createQuotaModule(explicitCore).methods['quota.list']({})
  assert.ok(explicitList.providers.some((provider) => provider.id === 'mine'), 'the explicit row is served')
  assert.equal(explicitList.providers.some((provider) => provider.id === 'auto-relay'), false, 'the detected duplicate is dropped')
  assert.equal(explicitList.detection.detected >= 1, true, 'detection still reports what it saw')

  // Switched off: no detection, no request at all.
  const offConfig = normalizeConfig(testConfig({
    storageDir: path.join(home, 'acc-off'),
    quotaProviders: [],
    quotaAutoDetect: false,
  }))
  const callsBefore = server.calls.length
  const offCore = createCore({ ctx: fakeCtx({ services: { credentials } }), config: offConfig, log: { info() {}, warn() {}, error() {} } })
  const offList = await createQuotaModule(offCore).methods['quota.list']({})
  assert.equal(offList.available, false)
  assert.equal(offList.detection.enabled, false)
  assert.equal(server.calls.length, callsBefore, 'auto-detect off sends nothing')
})

test('quota detect: an unresolvable credential is a visible skip, not a silent drop', async (t) => {
  const home = await makeTempHome(t)
  await mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), [
    '      providers:',
    '        relay:',
    '          apiKeyEnv: MISSING_RELAY_KEY',
    '          baseURL: https://relay.internal.example/v1',
  ].join('\n'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const config = normalizeConfig(testConfig({
    storageDir: path.join(home, 'acc'),
    quotaProviders: [],
    quotaAutoDetect: true,
  }))
  const core = createCore({ ctx: fakeCtx({ services: {} }), config, log: { info() {}, warn() {}, error() {} } })
  const listed = await createQuotaModule(core).methods['quota.list']({})
  const skip = listed.detection.skipped.find((entry) => entry.name === 'relay')
  assert.ok(skip, JSON.stringify(listed.detection))
  assert.match(skip.reason, /MISSING_RELAY_KEY/)
})

test('config: quota baseUrl must be an absolute http(s) URL', () => {
  const base = { enabled: true, storageDir: '/tmp/acc-quota-url' }
  for (const bad of ['file:///etc/passwd', 'ftp://example.com', '/api/usage', 'not a url', 'gopher://x/y']) {
    assert.throws(() => normalizeConfig({ ...base, quotaProviders: [{ id: 'x', flavor: 'deepseek', apiKey: 'k', baseUrl: bad }] }), /baseUrl/, bad)
  }
  const ok = normalizeConfig({ ...base, quotaProviders: [{ id: 'x', flavor: 'deepseek', apiKey: 'k', baseUrl: 'http://127.0.0.1:8080' }] })
  assert.equal(ok.quotaProviders[0].baseUrl, 'http://127.0.0.1:8080')
})

test('quota credentials: credentialsPath is absolute and never a host secret store', async () => {
  const { checkCredentialPath } = await import('../lib/core/quota.js')
  assert.equal(checkCredentialPath('/home/someone/.claude/.credentials.json').ok, true)
  assert.equal(checkCredentialPath('relative/token.json').ok, false)
  const hostSecret = checkCredentialPath('/home/someone/.dsh/.credentials.yaml')
  assert.equal(hostSecret.ok, false)
  assert.match(hostSecret.detail, /宿主凭据/)
  assert.equal(checkCredentialPath('/home/someone/.dsh/llm.env').ok, false)
  assert.equal(checkCredentialPath('/home/someone/.npmrc').ok, false)
  assert.equal(checkCredentialPath('/home/someone/.workbuddy/token.json').ok, false)
  assert.equal(checkCredentialPath('/tmp/acc-quota/claude.json').ok, true, 'an explicit test path is still allowed')
})

test('quota credentials: a denied credentialsPath reports invalid_credentials instead of reading it', async (t) => {
  const home = await makeTempHome(t)
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'bad', flavor: 'anthropic-oauth', credentialsPath: 'relative/token.json' }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers[0]
  assert.equal(provider.status, 'invalid_credentials')
  assert.match(String(provider.detail), /绝对路径/)
  // A host secret store is refused with its own reason, never read.
  const host = await buildQuota(t, {
    providers: [{ id: 'secret', flavor: 'anthropic-oauth', credentialsPath: `${home}/.dsh/.credentials.yaml` }],
  })
  const secret = (await host.methods['quota.list']({})).providers[0]
  assert.equal(secret.status, 'invalid_credentials')
  assert.match(String(secret.detail), /宿主凭据/)
})

test('quota: the Copilot snapshot keeps the completion allowance and names the real SKU', () => {
  // Live payload shape: `copilot_plan` is the entitlement tier (Copilot Free
  // also answers "individual"), the completion field is `completions`, and a
  // plan without premium requests reports 0/0 rather than omitting the field.
  const payload = {
    copilot_plan: 'individual',
    access_type_sku: 'free_limited_copilot',
    quota_reset_date_utc: '2027-01-01T00:00:00.000Z',
    quota_snapshots: {
      chat: { entitlement: 200, remaining: 200 },
      completions: { entitlement: 2000, remaining: 1200 },
      premium_interactions: { entitlement: 0, remaining: 0 },
    },
  }
  const parsed = CATALOG['github-copilot'].parse(payload, { nowMs: Date.parse('2026-12-02T04:00:00Z') })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.plan, 'Copilot Free')
  assert.ok(parsed.notes.includes('SKU: free_limited_copilot'))
  const keys = parsed.windows.map((window) => window.key)
  assert.deepEqual(keys, ['chat', 'completions'], 'the completion allowance is not dropped')
  const completions = parsed.windows.find((window) => window.key === 'completions')
  assert.equal(completions.usedPercent, 40)
  assert.equal(completions.remaining, 1200)
  assert.ok(parsed.notes.includes('当前计划不含 Premium 请求'))
})

test('quota: a paid Copilot plan keeps its own name and an unlimited window stays unlimited', () => {
  const paid = CATALOG['github-copilot'].parse(
    {
      copilot_plan: 'business',
      access_type_sku: 'copilot_business_seat',
      quota_snapshots: { chat: { unlimited: true }, premium_interactions: { entitlement: 300, remaining: 150 } },
    },
    { nowMs: Date.parse('2026-12-02T04:00:00Z') },
  )
  assert.equal(paid.plan, 'business')
  const chat = paid.windows.find((window) => window.key === 'chat')
  assert.equal(chat.unlimited, true)
  const premium = paid.windows.find((window) => window.key === 'premium_interactions')
  assert.equal(premium.usedPercent, 50)
})

test('quota detect: only providers the host actually routes are adopted', async (t) => {
  const server = await startServer(t, { '/v1/usage': () => ({ body: { mode: 'quota_limited', quota: { limit: 10, used: 1, remaining: 9 } } }) })
  const home = await makeTempHome(t)
  await mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), [
    '      providers:',
    '        relay:',
    '          apiKeyEnv: RELAY_API_KEY',
    `          baseURL: ${server.base}`,
    '        stale:',
    '          apiKeyEnv: STALE_API_KEY',
    `          baseURL: ${server.base}`,
  ].join('\n'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const credentials = { resolve: async () => ({ value: 'sk-test' }) }
  // The host answers with one route; `stale` only exists in the composition file.
  const llm = { listProviders: () => [{ id: 'relay', name: 'Relay' }] }
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc'), quotaAutoDetect: true }))
  const ctx = fakeCtx({ services: { credentials, llm } })
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  const module = createQuotaModule(core)
  const listed = await module.methods['quota.list']({})
  const ids = listed.providers.map((entry) => entry.id)
  assert.deepEqual(ids, ['auto-relay'], `adopted: ${ids.join(',')}`)
  const skip = listed.detection.skipped.find((entry) => entry.name === 'stale')
  assert.ok(skip, JSON.stringify(listed.detection.skipped))
  assert.match(skip.reason, /宿主没有启用这个供应商/)
})

test('quota detect: local logins stay out unless the operator opts in', async (t) => {
  const home = await makeTempHome(t)
  await mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), '      providers:\n')
  const gh = path.join(home, '.config', 'gh', 'hosts.yml')
  await mkdir(path.dirname(gh), { recursive: true })
  await writeFile(gh, 'github.com:\n    oauth_token: gho_fixture\n    user: someone\n')
  const previousHome = process.env.DSH_HOME
  const previousHomeDir = process.env.HOME
  process.env.DSH_HOME = home
  process.env.HOME = home
  t.after(() => {
    process.env.DSH_HOME = previousHome ?? ''
    if (previousHome === undefined) delete process.env.DSH_HOME
    process.env.HOME = previousHomeDir ?? ''
    if (previousHomeDir === undefined) delete process.env.HOME
  })
  const llm = { listProviders: () => [] }
  const build = (overrides) => {
    const ctx = fakeCtx({ services: { llm } })
    const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc'), quotaAutoDetect: true, ...overrides }))
    return createQuotaModule(createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } }))
  }
  const off = await build({}).methods['quota.list']({})
  assert.deepEqual(off.providers.map((entry) => entry.id), [], 'a gh login is not a configured provider')

  const on = await build({ quotaDetectLocalLogins: true }).methods['quota.list']({})
  assert.ok(on.providers.some((entry) => entry.id === 'auto-github-copilot'), JSON.stringify(on.providers.map((entry) => entry.id)))
})

test('quota: a configured OpenDesign route adopts the local daemon as its data source', async (t) => {
  // The AMR gateway answers /v1/models only; its quota lives in the local
  // daemon. Several routes sharing that daemon produce one card, and the daemon
  // is adopted *because* a provider is configured — not because a port listens.
  const daemon = await startServer(t, {
    '/api/mcp/install-info': () => ({ body: { ok: true, version: 'test' } }),
    '/api/quota': () => ({ body: { currency: 'USD', amount: 12.5 } }),
  })
  const home = await makeTempHome(t)
  await mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), [
    '      providers:',
    '        opendesgin:',
    '          apiKeyEnv: OPENDESGIN_API_KEY',
    '          baseURL: https://amr-link.open-design.ai/v1',
    '        myopendesign:',
    '          apiKeyEnv: MYOPENDESIGN_API_KEY',
    '          baseURL: https://amr-link.open-design.ai/v1',
  ].join('\n'))
  const previousHome = process.env.DSH_HOME
  const previousPortal = process.env.OPEN_DESIGN_PORTAL
  process.env.DSH_HOME = home
  process.env.OPEN_DESIGN_PORTAL = daemon.base
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousPortal === undefined) delete process.env.OPEN_DESIGN_PORTAL
    else process.env.OPEN_DESIGN_PORTAL = previousPortal
  })
  const llm = { listProviders: () => [{ id: 'opendesgin' }, { id: 'myopendesign' }] }
  // No control key: the daemon is the only source, and that is what this case pins.
  const credentials = { resolve: async (ref) => (ref === 'VELA_CONTROL_KEY' ? undefined : { value: 'sk-test' }) }
  const ctx = fakeCtx({ services: { llm, credentials } })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc'), quotaAutoDetect: true }))
  const module = createQuotaModule(createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } }))
  await module.init()
  const listed = await module.methods['quota.list']({ force: true })
  const cards = listed.providers.filter((entry) => entry.flavor === 'opendesign-vela')
  assert.equal(cards.length, 1, `one card per daemon: ${listed.providers.map((entry) => entry.id).join(',')}`)
  assert.match(cards[0].label, /opendesgin/)
  assert.match(cards[0].label, /myopendesign/, 'both routes are named')
  assert.equal(cards[0].detectSource, 'model-provider-daemon')
  assert.equal(cards[0].detected, true)
})

test('quota: an OpenDesign route stays skipped when the daemon is down', async (t) => {
  const home = await makeTempHome(t)
  await mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), [
    '      providers:',
    '        opendesgin:',
    '          apiKeyEnv: OPENDESGIN_API_KEY',
    '          baseURL: https://amr-link.open-design.ai/v1',
  ].join('\n'))
  const previousHome = process.env.DSH_HOME
  const previousPortal = process.env.OPEN_DESIGN_PORTAL
  process.env.DSH_HOME = home
  // Nothing listens here: the refusal is a skip with the reason, never a guess.
  process.env.OPEN_DESIGN_PORTAL = 'http://127.0.0.1:9'
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousPortal === undefined) delete process.env.OPEN_DESIGN_PORTAL
    else process.env.OPEN_DESIGN_PORTAL = previousPortal
  })
  const llm = { listProviders: () => [{ id: 'opendesgin' }] }
  // Neither credential exists, so both routes are unavailable.
  const credentials = { resolve: async (ref) => (ref === 'VELA_CONTROL_KEY' ? undefined : { value: 'sk-test' }) }
  const ctx = fakeCtx({ services: { llm, credentials } })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc'), quotaAutoDetect: true }))
  const module = createQuotaModule(createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } }))
  const listed = await module.methods['quota.list']({ force: true })
  assert.equal(listed.providers.some((entry) => entry.flavor === 'opendesign-vela'), false)
  assert.equal(listed.providers.some((entry) => entry.flavor === 'opendesign-vela-cloud'), false)
  const skip = listed.detection.skipped.find((entry) => entry.name === 'opendesgin')
  assert.ok(skip, JSON.stringify(listed.detection.skipped))
  assert.match(skip.reason, /daemon 未运行/)
  assert.match(skip.reason, /VELA_CONTROL_KEY/)
})

/* OpenDesign: the control plane replaces the daemon, and the windows come with it. */

test('quota: an OpenDesign control key reads the plan, wallet and windows from the control plane', async (t) => {
  const server = await startServer(t, {
    '/api/v1/workspaces/current': () => ({
      body: {
        workspaceId: 'w1',
        workspaceName: 'acc',
        role: 'owner',
        memberStatus: 'active',
        lifecycleState: 'active',
      },
    }),
    '/api/v1/workspaces/w1/billing/snapshot': () => ({
      body: {
        schemaVersion: 1,
        billingMode: 'shared',
        memberCount: 1,
        plan: { tier: 'go', interval: 'month' },
        wallet: { balanceUsd: '1.0000', expiresAt: '2026-12-29T03:45:31.000Z' },
        walletBreakdown: [{ kind: 'plan_grant', amountUsd: '1.0000', expiresAt: '2026-12-29T03:45:31.000Z', restriction: null }],
        designPlanWindows: [
          { kind: '5h', resetsAt: '2026-12-03T07:45:31.000Z', remainingCredits: '49998', limitCredits: '50000' },
          { kind: '7d', resetsAt: '2026-12-06T03:45:31.000Z', remainingCredits: '4374', limitCredits: '150000' },
        ],
      },
    }),
  })
  // A daemon that answers everything, to prove it is never asked.
  const daemon = await startServer(t, { '/api/mcp/install-info': () => ({ body: { daemonUrl: 'http://elsewhere' } }) })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'od', flavor: 'opendesign-vela-cloud', baseUrl: server.base, apiKey: 'vela_ctrl_test' }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers.find((entry) => entry.id === 'od')
  assert.ok(provider, JSON.stringify(listed.providers.map((entry) => entry.id)))
  assert.equal(provider.status, 'ok')
  assert.equal(provider.plan, 'go')
  assert.equal(provider.balance.amount, 1)
  assert.equal(provider.balance.currency, 'USD')
  // A `plan_grant` is not a paid top-up: the label says so, and the period end
  // travels with it instead of being dropped.
  assert.equal(provider.balance.label, '套餐赠送额度')
  assert.equal(provider.balance.expiresAt, Math.round(Date.parse('2026-12-29T03:45:31.000Z') / 1000))
  assert.equal(provider.windows.length, 2, 'both allowance windows are mapped')
  const five = provider.windows.find((window) => window.key === 'five_hour')
  assert.equal(five.usedPercent, 0)
  assert.equal(five.limit, 50000)
  const week = provider.windows.find((window) => window.key === 'weekly')
  // 1 - 4374/150000 = 97.084 % → the panel keeps one decimal.
  assert.equal(week.usedPercent, 97.1)
  assert.equal(week.windowSeconds, 7 * 24 * 3600)
  // The daemon's install-info was never requested.
  assert.deepEqual(daemon.calls.filter((call) => call.url.startsWith('/api/mcp')), [])
  assert.equal(JSON.stringify(listed).includes('vela_ctrl_test'), false, 'the key never reaches the client')
})

test('quota: a pinned workspace skips the discovery call', async (t) => {
  const server = await startServer(t, {
    '/api/v1/workspaces/w2/billing/snapshot': () => ({
      body: { plan: { tier: 'max' }, wallet: { balanceUsd: '0' }, designPlanWindows: [{ kind: '5h', remainingCredits: '10', limitCredits: '100' }] },
    }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'od', flavor: 'opendesign-vela-cloud', baseUrl: server.base, apiKey: 'k', workspaceId: 'w2' }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers.find((entry) => entry.id === 'od')
  assert.equal(provider.status, 'ok')
  assert.deepEqual(server.calls.map((call) => call.url), ['/api/v1/workspaces/w2/billing/snapshot'])
})

test('quota: control-plane failures keep their own classification', async (t) => {
  for (const [status, expected] of [[401, 'unauthorized'], [403, 'forbidden'], [500, 'server']]) {
    const server = await startServer(t, {
      '/api/v1/workspaces/current': () => ({ status, body: { error: 'nope' } }),
    })
    const { methods } = await buildQuota(t, {
      providers: [{ id: 'od', flavor: 'opendesign-vela-cloud', baseUrl: server.base, apiKey: 'k' }],
    })
    const listed = await methods['quota.list']({})
    const provider = listed.providers.find((entry) => entry.id === 'od')
    assert.notEqual(provider.status, 'ok', `${status} must not read as ok`)
    if (expected === 'unauthorized' || expected === 'forbidden') {
      assert.match(String(provider.status), /unauthenticated|forbidden/, `${status} → ${provider.status}`)
    }
  }
})

test('quota: a snapshot without windows or balance is a parse failure, not an empty success', async (t) => {
  const server = await startServer(t, {
    '/api/v1/workspaces/current': () => ({ body: { workspaceId: 'w1' } }),
    '/api/v1/workspaces/w1/billing/snapshot': () => ({ body: { plan: { tier: 'go' } } }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'od', flavor: 'opendesign-vela-cloud', baseUrl: server.base, apiKey: 'k' }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers.find((entry) => entry.id === 'od')
  assert.notEqual(provider.status, 'ok')
  assert.match(String(provider.detail), /designPlanWindows|快照/)
})

/* ZenMux and LiteLLM: the two window sources taken from a documented contract. */

test('quota: ZenMux maps its two quota blocks and its PAYG balance', async (t) => {
  const server = await startServer(t, {
    '/api/v1/management/subscription/detail': () => ({
      body: {
        success: true,
        data: {
          plan: { tier: 'pro', expires_at: '2026-12-30T00:00:00.000Z' },
          account_status: 'healthy',
          quota_5_hour: { usage_percentage: 0.25, max_flows: 100, used_flows: 25, remaining_flows: 75, resets_at: '2026-12-03T09:00:00.000Z' },
          quota_7_day: { usage_percentage: 0.8, max_flows: 500, used_flows: 400, remaining_flows: 100, resets_at: '2026-12-08T00:00:00.000Z' },
        },
      },
    }),
    '/api/v1/management/payg/balance': () => ({ body: { data: { currency: 'usd', total_credits: 12.5 } } }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'zm', flavor: 'zenmux', baseUrl: server.base, apiKey: 'mgmt' }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers.find((entry) => entry.id === 'zm')
  assert.equal(provider.status, 'ok')
  assert.equal(provider.plan, 'pro', 'the tier is reported as the plan')
  assert.equal(provider.windows.length, 2)
  const five = provider.windows.find((window) => window.key === 'five_hour')
  assert.equal(five.usedPercent, 25, 'the upstream fraction becomes a percentage')
  assert.equal(five.windowSeconds, 5 * 3600)
  const week = provider.windows.find((window) => window.key === 'weekly')
  assert.equal(week.usedPercent, 80)
  assert.equal(week.limit, 500)
})

test('quota: ZenMux rejects a response without success/data', async (t) => {
  const server = await startServer(t, {
    '/api/v1/management/subscription/detail': () => ({ body: { plan: { tier: 'pro' } } }),
  })
  const { methods } = await buildQuota(t, {
    providers: [{ id: 'zm', flavor: 'zenmux', baseUrl: server.base, apiKey: 'mgmt' }],
  })
  const listed = await methods['quota.list']({})
  const provider = listed.providers.find((entry) => entry.id === 'zm')
  assert.notEqual(provider.status, 'ok')
  assert.match(String(provider.detail), /success/)
})

test('quota: LiteLLM shows a budget window and falls back to a spend figure', async (t) => {
  const routes = {
    '/key/info': () => ({ body: { info: { spend: 4.5, max_budget: 15, budget_reset_at: '2026-12-31T00:00:00.000Z', key_name: 'acc' } } }),
  }
  const withBudget = await startServer(t, routes)
  const budgeted = await buildQuota(t, { providers: [{ id: 'll', flavor: 'litellm', baseUrl: withBudget.base, apiKey: 'sk-1' }] })
  const listed = await budgeted.methods['quota.list']({})
  const provider = listed.providers.find((entry) => entry.id === 'll')
  assert.equal(provider.status, 'ok')
  assert.equal(provider.plan, 'acc')
  assert.equal(provider.windows.length, 1, 'a key with a budget gets one window')
  assert.equal(provider.windows[0].used, 4.5)
  assert.equal(provider.windows[0].limit, 15)
  assert.equal(provider.windows[0].usedPercent, 30)
  assert.equal(provider.balance.amount, 10.5, 'remaining budget')
  assert.equal(provider.balance.label, 'Key 剩余预算')

  const noBudget = await startServer(t, { '/key/info': () => ({ body: { info: { spend: 9.25, max_budget: 0 } } }) })
  const spent = await buildQuota(t, { providers: [{ id: 'll', flavor: 'litellm', baseUrl: noBudget.base, apiKey: 'sk-2' }] })
  const listedSpend = await spent.methods['quota.list']({})
  const spentProvider = listedSpend.providers.find((entry) => entry.id === 'll')
  assert.equal(spentProvider.windows.length, 0, 'no budget means no window')
  assert.equal(spentProvider.balance.amount, 9.25)
  assert.equal(spentProvider.balance.label, 'Key 已用（无预算上限）', 'spend is labelled as spend, never as balance')
})

/* Endpoint overrides: a deployment can move the query port without touching env vars. */

test('quota endpoints: the shipped default is reported when nothing overrides it', async (t) => {
  const { methods } = await buildQuota(t, { providers: [] })
  const answer = await methods['quota.endpoints.get']({})
  assert.equal(answer.opendesignPortal, 'http://127.0.0.1:7457')
  assert.equal(answer.opendesignSource, 'default')
  assert.equal(answer.defaultPortal, 'http://127.0.0.1:7457')
})

test('quota endpoints: a stored portal wins and is reported as such', async (t) => {
  const { methods } = await buildQuota(t, { providers: [] })
  const saved = await methods['quota.endpoints.set']({ opendesignPortal: 'http://127.0.0.1:7555/' })
  assert.equal(saved.opendesignPortal, 'http://127.0.0.1:7555', 'trailing slash is normalised')
  assert.equal(saved.opendesignSource, 'settings')
  const read = await methods['quota.endpoints.get']({})
  assert.equal(read.opendesignPortal, 'http://127.0.0.1:7555')
  assert.equal(read.opendesignSource, 'settings')
  // An empty value clears the override instead of storing a blank target.
  const cleared = await methods['quota.endpoints.set']({ opendesignPortal: '' })
  assert.equal(cleared.opendesignSource, process.env.OPEN_DESIGN_PORTAL ? 'environment' : 'default')
})

test('quota endpoints: an invalid portal is refused with a readable reason', async (t) => {
  const { methods } = await buildQuota(t, { providers: [] })
  for (const value of ['ftp://127.0.0.1:7457', 'not a url', 'http://']) {
    await assert.rejects(() => methods['quota.endpoints.set']({ opendesignPortal: value }), /合法 URL|只支持 http|缺少主机名/)
  }
  const read = await methods['quota.endpoints.get']({})
  assert.equal(read.opendesignSource, process.env.OPEN_DESIGN_PORTAL ? 'environment' : 'default', 'a refusal writes nothing')
})

test('quota detect: the stored portal is the one probed', async (t) => {
  const home = await makeTempHome(t)
  await mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(path.join(home, 'profiles', 'web', 'cordis.patch.yml'), [
    '      providers:',
    '        opendesgin:',
    '          apiKeyEnv: OPENDESGIN_API_KEY',
    '          baseURL: https://amr-link.open-design.ai/v1',
  ].join('\n'))
  const daemon = await startServer(t, { '/api/mcp/install-info': () => ({ body: { daemonUrl: 'http://elsewhere' } }) })
  const previousHome = process.env.DSH_HOME
  const previousPortal = process.env.OPEN_DESIGN_PORTAL
  process.env.DSH_HOME = home
  delete process.env.OPEN_DESIGN_PORTAL
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousPortal === undefined) delete process.env.OPEN_DESIGN_PORTAL
    else process.env.OPEN_DESIGN_PORTAL = previousPortal
  })
  const llm = { listProviders: () => [{ id: 'opendesgin' }] }
  const credentials = { resolve: async (ref) => (ref === 'VELA_CONTROL_KEY' ? undefined : { value: 'sk-test' }) }
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc'), quotaAutoDetect: true }))
  const module = createQuotaModule(createCore({ ctx: fakeCtx({ services: { llm, credentials } }), config, log: { info() {}, warn() {}, error() {} } }))
  await module.methods['quota.endpoints.set']({ opendesignPortal: daemon.base })
  const listed = await module.methods['quota.list']({ force: true })
  const card = listed.providers.find((entry) => entry.flavor === 'opendesign-vela')
  assert.ok(card, JSON.stringify(listed.detection))
  // The proof is the request the daemon received: that is the port the plugin used.
  assert.ok(
    daemon.calls.some((call) => call.url.startsWith('/api/mcp/install-info')),
    `the configured port must be probed: ${JSON.stringify(daemon.calls.map((call) => call.url))}`,
  )

})
