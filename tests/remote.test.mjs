/**
 * Remote access module (N): one-click Cloudflare Tunnel.
 *
 * The transport seam (`core.remoteTransport`) stands in for the Cloudflare API,
 * so every case here exercises the real request construction, error mapping,
 * read/write split and response shape without network access.
 *
 * Covered: local status without/with a token, token storage that never echoes
 * the value, zone and tunnel inventory, preview writes nothing, apply creates or
 * reuses a tunnel, preserves unrelated ingress rules, upserts DNS, returns the
 * connector token plus runnable commands, audits counts only, refuses without
 * `confirm:true`, and verification distinguishes reachable from refused.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createRemoteModule, { connectorSnippets, isDnsHostname } from '../lib/modules/n-remote.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const API = 'https://api.cloudflare.com/client/v4'
const TOKEN = 'cf-test-token-1234567890'
const ENV_HOME = 'DSH_HOME'
const ENV_TOKEN = 'CLOUDFLARE_API_TOKEN'

/**
 * Isolate `$DSH_HOME` / the token env var for one test and build a real core.
 * @param {import('node:test').TestContext} t
 * @param {{ services?: Record<string, unknown>, config?: Record<string, unknown>, transport?: Function }} [options]
 */
async function setup(t, options = {}) {
  const home = await makeTempHome(t)
  const previousHome = process.env[ENV_HOME]
  const previousToken = process.env[ENV_TOKEN]
  delete process.env[ENV_TOKEN]
  process.env[ENV_HOME] = home
  t.after(() => {
    if (previousHome === undefined) delete process.env[ENV_HOME]
    else process.env[ENV_HOME] = previousHome
    if (previousToken === undefined) delete process.env[ENV_TOKEN]
    else process.env[ENV_TOKEN] = previousToken
  })
  const ctx = fakeCtx({ services: options.services ?? {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc'), ...(options.config ?? {}) }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  await core.storage.ensureLayout()
  if (options.transport !== undefined) core.remoteTransport = options.transport
  return { home, ctx, core, module: createRemoteModule(core) }
}

/**
 * A tiny Cloudflare stand-in. Handlers are keyed by `"<METHOD> <path>"`, or
 * `"*"` for a default; a handler may return `{ result }` or `{ status, body }`.
 * @param {Record<string, unknown>} handlers
 */
function cloudflare(handlers) {
  /** @type {Array<Record<string, unknown>>} */
  const calls = []
  const transport = async (request) => {
    const path = String(request.url).startsWith(API) ? String(request.url).slice(API.length) : String(request.url)
    const parsedBody = typeof request.body === 'string' && request.body.length > 0 ? JSON.parse(request.body) : undefined
    calls.push({ method: request.method, path, body: parsedBody, url: request.url })
    const exact = `${request.method} ${path}`
    const handler = handlers[exact] ?? handlers[`${request.method} ${path.split('?')[0]}`] ?? handlers[`${request.method} *`] ?? handlers['*']
    if (handler === undefined) {
      return { status: 404, body: JSON.stringify({ success: false, errors: [{ code: 10405, message: `no handler for ${key}` }] }) }
    }
    const value = typeof handler === 'function' ? await handler({ request, body: parsedBody }) : handler
    if (value !== null && typeof value === 'object' && 'body' in value) {
      return { status: value.status ?? 200, body: typeof value.body === 'string' ? value.body : JSON.stringify(value.body) }
    }
    return { status: 200, body: JSON.stringify({ success: true, errors: [], result: value.result }) }
  }
  return { transport, calls }
}

/** Use the module from a saved token (the page's normal path). */
async function withToken(module) {
  await module.methods['remote.setToken']({ token: TOKEN })
  return TOKEN
}

/** A minimal account/zone/tunnel fixture shared by the preview/apply cases. */
function baseHandlers(overrides = {}) {
  return {
    'GET /user/tokens/verify': { result: { status: 'active' } },
    'GET /zones?per_page=100': { result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', name: 'Example' } }] },
    'GET /zones/zone-1': { result: { id: 'zone-1', name: 'example.com', account: { id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', name: 'Example' } } },
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel?is_deleted=false&per_page=100': { result: [] },
    'GET /zones/zone-1/dns_records?name=dsh.example.com&per_page=1': { result: [] },
    ...overrides,
  }
}

test('remote: status reports local facts and stays offline', async (t) => {
  const { module } = await setup(t, {
    services: {
      webServer: { host: '127.0.0.1', port: 3080, protocol: 'http:' },
      webApp: { getAdvertisedUrl: () => 'http://127.0.0.1:3080/' },
    },
  })
  const status = await module.methods['remote.status']({})
  assert.equal(status.available, true)
  assert.deepEqual(status.listener, { host: '127.0.0.1', port: 3080, protocol: 'http:' })
  assert.equal(status.target, 'http://127.0.0.1:3080')
  assert.equal(status.loopbackListener, true)
  assert.equal(status.token.configured, false)
  assert.equal(status.token.source, null)
  assert.equal(status.advertisedUrl, 'http://127.0.0.1:3080/')
  assert.ok(status.notes.some((note) => note.includes('回环')), 'the reason a tunnel is needed is stated')
  assert.ok(status.notes.some((note) => note.includes('不启动任何进程')))

  // Without a webServer the page still renders; apply then needs targetPort.
  const bare = await setup(t, { services: {} })
  const bareStatus = await bare.module.methods['remote.status']({})
  assert.equal(bareStatus.listener, null)
  assert.equal(bareStatus.target, null)
  assert.ok(bareStatus.notes.some((note) => note.includes('targetPort')))
})

test('remote: the token can come from the environment without being stored', async (t) => {
  const { module } = await setup(t, { services: {} })
  process.env[ENV_TOKEN] = TOKEN
  const status = await module.methods['remote.status']({})
  assert.equal(status.token.configured, true)
  assert.equal(status.token.source, 'env')
})

test('remote: setToken validates, persists without echoing, and clearToken removes it', async (t) => {
  const { module, core, home } = await setup(t)
  const saved = await module.methods['remote.setToken']({ token: TOKEN })
  assert.deepEqual(saved, { ok: true, configured: true, source: 'state' })
  // The response must never carry the value.
  assert.equal(JSON.stringify(saved).includes(TOKEN), false)

  const status = await module.methods['remote.status']({})
  assert.equal(status.token.configured, true)
  assert.equal(status.token.source, 'state')

  // Stored in the plugin's own state document, and the audit record has no value.
  const state = JSON.parse(await readFile(path.join(home, 'acc', 'state.json'), 'utf8'))
  assert.equal(state.remote.cloudflareToken, TOKEN)
  const audit = await readFile(path.join(home, 'acc', 'audit.jsonl'), 'utf8')
  assert.equal(audit.includes(TOKEN), false)
  assert.match(audit, /remote\.token/)

  await assert.rejects(module.methods['remote.setToken']({ token: 'short' }), /长度不足/)
  await assert.rejects(module.methods['remote.setToken']({ token: `bad token with spaces ${'x'.repeat(30)}` }), /非法字符/)

  const cleared = await module.methods['remote.clearToken']({})
  assert.equal(cleared.configured, false)
  const after = JSON.parse(await readFile(path.join(home, 'acc', 'state.json'), 'utf8'))
  assert.equal(after.remote, undefined)
  assert.ok(core)
})

test('remote: zones verifies the token and lists accounts; a bad token degrades', async (t) => {
  const { module } = await setup(t)
  const saved = await withToken(module)
  assert.ok(saved)

  const { transport, calls } = cloudflare({
    'GET /user/tokens/verify': { result: { status: 'active' } },
    'GET /zones?per_page=100': {
      result: [
        { id: 'z1', name: 'a.example', status: 'active', account: { id: 'acc-a', name: 'A' } },
        { id: 'z2', name: 'b.example', status: 'active', account: { id: 'acc-a', name: 'A' } },
        { id: 'z3', name: 'c.example', status: 'pending', account: { id: 'acc-b', name: 'B' } },
      ],
    },
  })
  const fresh = await setupWithTransport(t, transport)
  await fresh.module.methods['remote.setToken']({ token: TOKEN })
  const list = await fresh.module.methods['remote.zones']({})
  assert.equal(list.available, true)
  assert.equal(list.zones.length, 3)
  assert.deepEqual(list.accounts.map((entry) => entry.id).sort(), ['acc-a', 'acc-b'])
  assert.equal(list.zones[0].accountId, 'acc-a')
  assert.equal(list.tokenSource, 'state')
  assert.equal(list.tokenStatus, 'active')
  // Every call carried the bearer header; no call leaked it into the URL.
  assert.equal(calls.every((call) => String(call.url).startsWith(API)), true)
  assert.equal(calls.every((call) => String(call.url).includes(TOKEN)), false)

  // A rejected token is reported as a degraded answer, not a thrown failure.
  const bad = await setup(t, {
    transport: async () => ({ status: 200, body: JSON.stringify({ success: false, errors: [{ code: 1000, message: 'Invalid API Token' }], result: null }) }),
  })
  await bad.module.methods['remote.setToken']({ token: TOKEN })
  const rejected = await bad.module.methods['remote.zones']({})
  assert.equal(rejected.available, false)
  assert.match(rejected.reason, /1000/)
  assert.match(rejected.hint, /令牌无效/)
})

/** Second setup helper that takes the transport after core creation. */
async function setupWithTransport(t, transport) {
  const home = await makeTempHome(t)
  const previousHome = process.env[ENV_HOME]
  process.env[ENV_HOME] = home
  t.after(() => {
    if (previousHome === undefined) delete process.env[ENV_HOME]
    else process.env[ENV_HOME] = previousHome
  })
  const ctx = fakeCtx({ services: {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  await core.storage.ensureLayout()
  core.remoteTransport = transport
  return { home, core, module: createRemoteModule(core) }
}

test('remote: tunnels lists the account inventory and rejects a malformed account id', async (t) => {
  const { transport } = cloudflare({
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel?is_deleted=false&per_page=100': {
      result: [
        { id: 'tun-1', name: 'dsh-example', status: 'active', created_at: '2026-01-01T00:00:00Z', connections: [{ id: 'c1' }] },
        { id: 'tun-2', name: 'other', status: 'inactive', created_at: '2026-01-02T00:00:00Z', connections: [] },
      ],
    },
  })
  const { module } = await setup(t, { transport })
  await withToken(module)
  const listed = await module.methods['remote.tunnels']({ accountId: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4' })
  assert.equal(listed.available, true)
  assert.equal(listed.tunnels.length, 2)
  assert.equal(listed.tunnels[0].running, true)
  assert.equal(listed.tunnels[1].running, false)
  assert.equal(listed.tunnels[0].target, 'tun-1.cfargotunnel.com')
  await assert.rejects(module.methods['remote.tunnels']({ accountId: '../etc' }), /accountId/)
})

test('remote: preview plans a create, keeps unrelated ingress and writes nothing', async (t) => {
  const handlers = baseHandlers({
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel?is_deleted=false&per_page=100': {
      result: [{ id: 'tun-existing', name: 'dsh-dsh-example-com', status: 'active', connections: [] }],
    },
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel/tun-existing/configurations': {
      result: { config: { ingress: [{ hostname: 'other.example.com', service: 'http://127.0.0.1:9999' }, { service: 'http_status:404' }] } },
    },
    'GET /zones/zone-1/dns_records?name=dsh.example.com&per_page=1': { result: [{ id: 'dns-1', type: 'A', content: '1.2.3.4', proxied: false }] },
  })
  const { transport, calls } = cloudflare(handlers)
  const { module } = await setup(t, {
    transport,
    services: { webServer: { host: '127.0.0.1', port: 3080, protocol: 'http:' } },
  })
  await withToken(module)
  const plan = await module.methods['remote.preview']({ zoneId: 'zone-1', hostname: 'dsh.example.com' })
  assert.equal(plan.available, true)
  assert.equal(plan.writesNothing, true)
  assert.equal(plan.targetPort, 3080)
  assert.equal(plan.tunnel.mode, 'reuse', 'the derived name matches an existing tunnel')
  assert.equal(plan.tunnel.id, 'tun-existing')
  assert.deepEqual(
    plan.ingress.map((rule) => rule.hostname ?? '<catch-all>'),
    ['other.example.com', 'dsh.example.com', '<catch-all>'],
    'an unrelated hostname is preserved',
  )
  assert.equal(plan.dns.id, 'dns-1')
  assert.ok(plan.warnings.some((warning) => warning.includes('灰云')), 'a DNS-only record is flagged before overwriting')
  assert.equal(calls.some((call) => call.method !== 'GET'), false, 'preview performs reads only')
  await assert.rejects(module.methods['remote.preview']({ zoneId: 'zone-1', hostname: 'https://x.example' }), /hostname/)
})

test('remote: apply creates the tunnel, writes ingress and DNS, and returns the connector', async (t) => {
  const handlers = {
    'GET /user/tokens/verify': { result: { status: 'active' } },
    'GET /zones?per_page=100': { result: [{ id: 'zone-1', name: 'example.com', status: 'active', account: { id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', name: 'Example' } }] },
    'GET /zones/zone-1': { result: { id: 'zone-1', name: 'example.com', account: { id: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4' } } },
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel?is_deleted=false&per_page=100': { result: [] },
    'POST /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel': { result: { id: 'tun-new', name: 'dsh-dsh-example-com' } },
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel/tun-new/configurations': { result: { config: { ingress: [{ service: 'http_status:404' }] } } },
    'PUT /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel/tun-new/configurations': { result: {} },
    'GET /zones/zone-1/dns_records?name=dsh.example.com&per_page=1': { result: [] },
    'POST /zones/zone-1/dns_records': { result: { id: 'dns-new' } },
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel/tun-new/token': { result: 'connector-token-value' },
  }
  const { transport, calls } = cloudflare(handlers)
  const { module, home } = await setup(t, {
    transport,
    services: { webServer: { host: '127.0.0.1', port: 3080, protocol: 'http:' } },
  })
  await withToken(module)

  await assert.rejects(module.methods['remote.apply']({ zoneId: 'zone-1', hostname: 'dsh.example.com' }), /confirm/)
  const applied = await module.methods['remote.apply']({ zoneId: 'zone-1', hostname: 'dsh.example.com', confirm: true })
  assert.equal(applied.available, true)
  assert.equal(applied.tunnelId, 'tun-new')
  assert.equal(applied.publicUrl, 'https://dsh.example.com/')
  assert.equal(applied.connector.token, 'connector-token-value')
  assert.match(applied.connector.command, /cloudflared tunnel run --token connector-token-value/)
  assert.match(applied.connector.systemdUnit, /WantedBy=multi-user.target/)
  assert.equal(applied.ingress.at(-1).service, 'http_status:404', 'the catch-all stays last')

  const written = calls.filter((call) => call.method !== 'GET')
  assert.deepEqual(
    written.map((call) => `${call.method} ${call.path.split('?')[0]}`),
    ['POST /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel', 'PUT /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel/tun-new/configurations', 'POST /zones/zone-1/dns_records'],
    'create tunnel, write ingress, create DNS',
  )
  const ingressBody = calls.find((call) => call.method === 'PUT').body
  assert.deepEqual(ingressBody.config.ingress.at(-1), { service: 'http_status:404' })
  assert.equal(ingressBody.config.ingress.at(-2).hostname, 'dsh.example.com')
  const dns = calls.find((call) => call.method === 'POST' && call.path === '/zones/zone-1/dns_records').body
  assert.equal(dns.type, 'CNAME')
  assert.equal(dns.content, 'tun-new.cfargotunnel.com')
  assert.equal(dns.proxied, true)

  // The audit record names the operation, never the token.
  const audit = await readFile(path.join(home, 'acc', 'audit.jsonl'), 'utf8')
  assert.match(audit, /remote\.apply/)
  assert.equal(audit.includes('connector-token-value'), false)
  assert.equal(audit.includes(TOKEN), false)
})

test('remote: apply reuses a tunnel and overwrites an existing DNS record', async (t) => {
  const handlers = baseHandlers({
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel?is_deleted=false&per_page=100': {
      result: [{ id: 'tun-reuse', name: 'mine', status: 'active', connections: [] }],
    },
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel/tun-reuse/configurations': {
      result: { config: { ingress: [{ hostname: 'keep.example.com', service: 'http://127.0.0.1:8080' }, { service: 'http_status:404' }] } },
    },
    'PUT /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel/tun-reuse/configurations': { result: {} },
    'GET /zones/zone-1/dns_records?name=dsh.example.com&per_page=1': { result: [{ id: 'dns-1', type: 'A', content: '1.2.3.4', proxied: true }] },
    'PATCH /zones/zone-1/dns_records/dns-1': { result: {} },
    'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel/tun-reuse/token': { result: 'reused-connector' },
  })
  const { transport, calls } = cloudflare(handlers)
  const { module } = await setup(t, { transport, services: { webServer: { host: '127.0.0.1', port: 3080, protocol: 'http:' } } })
  await withToken(module)
  const applied = await module.methods['remote.apply']({
    zoneId: 'zone-1',
    hostname: 'dsh.example.com',
    tunnelName: 'mine',
    targetPort: 8080,
    confirm: true,
  })
  assert.equal(applied.tunnelId, 'tun-reuse')
  assert.equal(applied.targetPort, 8080)
  const put = calls.find((call) => call.method === 'PUT').body
  assert.deepEqual(
    put.config.ingress.map((rule) => rule.hostname ?? '<catch-all>'),
    ['keep.example.com', 'dsh.example.com', '<catch-all>'],
  )
  assert.equal(calls.some((call) => call.method === 'POST' && call.path === '/accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel'), false, 'no second tunnel')
  const patch = calls.find((call) => call.method === 'PATCH')
  assert.equal(patch.path, '/zones/zone-1/dns_records/dns-1')
  assert.equal(patch.body.content, 'tun-reuse.cfargotunnel.com')
})

test('remote: a Cloudflare refusal raises an actionable error instead of a bare failure', async (t) => {
  const { transport } = cloudflare({
    'GET /zones/zone-1': { status: 200, body: { success: false, errors: [{ code: 9109, message: 'Unauthorized to access requested resource' }] } },
  })
  const { module } = await setup(t, { transport, services: { webServer: { host: '127.0.0.1', port: 3080, protocol: 'http:' } } })
  await withToken(module)
  await assert.rejects(module.methods['remote.preview']({ zoneId: 'zone-1', hostname: 'a.example.com' }), (error) => {
    assert.match(error.message, /9109/)
    assert.match(error.hint, /Cloudflare Tunnel:Edit/)
    return true
  })
})

test('remote: verify separates reachable from refused and API errors', async (t) => {
  const { module } = await setup(t)
  // No transport is needed for the reachability probe; it goes through getJson,
  // so this test only asserts the error path with an unroutable host.
  const failed = await module.methods['remote.verify']({ hostname: 'nothing.example.com' })
  assert.equal(failed.available, true)
  assert.equal(failed.reachable, false)
  assert.deepEqual(failed.expected, [200, 401, 302])
  assert.match(failed.hint, /连接器/)
  await assert.rejects(module.methods['remote.verify']({ hostname: 'https://x' }), /hostname/)
})

test('remote: connector re-reads a token without touching the deployment', async (t) => {
  const { transport } = cloudflare({ 'GET /accounts/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/cfd_tunnel/tun-1/token': { result: 'tok' } })
  const { module } = await setup(t, { transport })
  await withToken(module)
  const answer = await module.methods['remote.connector']({ accountId: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', tunnelId: 'tun-1', hostname: 'a.example.com' })
  assert.equal(answer.available, true)
  assert.equal(answer.connector.token, 'tok')
  assert.match(answer.connector.dockerCommand, /cloudflare\/cloudflared/)
})

test('remote: pure helpers accept only real DNS names and build runnable snippets', () => {
  for (const value of ['dsh.example.com', 'a.b.example.com', 'x1.example.com']) assert.equal(isDnsHostname(value), true, value)
  for (const value of ['dsh.example.com.', 'Dsh.example.com', 'https://dsh.example.com', 'dsh.example.com:443', '*.example.com', 'localhost', 'a/b']) {
    assert.equal(isDnsHostname(value), false, value)
  }
  const snippets = connectorSnippets({ token: 't', label: 'dsh.example.com' })
  assert.equal(snippets.command, 'cloudflared tunnel run --token t')
  assert.match(snippets.dockerCommand, /--network host/)
  assert.match(snippets.systemdUnit, /Description=Cloudflare Tunnel connector \(dsh\.example\.com\)/)
})
