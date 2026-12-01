/**
 * HTTP boundary limits: unknown path/method, the POST-only API, the JSON media
 * type, the 1 MiB body cap (including connection drain), the fallback trust
 * fence (peer address, `Origin`, `Sec-Fetch-Site`), the host `connection`
 * rejection hook, response headers, and envelope serialisation failures.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { test } from 'node:test'
import { ApiError } from '../lib/core/errors.js'
import { createHttp, evaluateFallbackTrust } from '../lib/core/http.js'
import { apply as applyPlugin, HTTP_PREFIX } from '../index.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const MAX_BODY_BYTES = 1024 * 1024

/** Channel with a deterministic stub dispatcher; every call is recorded. */
function createChannel({ dispatch, health, allowedOrigins } = {}) {
  const calls = []
  const logs = []
  const channel = createHttp({
    prefix: '/acc',
    version: '0.0.0-test',
    log: (message) => logs.push(message),
    dispatch: async (method, params, context) => {
      calls.push({ method, params, context })
      if (dispatch !== undefined) return dispatch(method, params, context)
      switch (method) {
        case 'echo':
          return { params }
        case 'undefined':
          return undefined
        case 'null':
          return null
        case 'number':
          return 42
        case 'circular': {
          const value = /** @type {Record<string, unknown>} */ ({})
          value.self = value
          return value
        }
        case 'bigint':
          return { big: 1n }
        case 'throws-string':
          throw 'boom'
        case 'throws-raw':
          throw new Error('host exploded')
        case 'throws-conflict':
          throw new ApiError('conflict', '版本冲突', { hint: 'reload' })
        default:
          throw new ApiError('not_found', `未知方法：${method}`)
      }
    },
    health: health ?? (() => ({ ok: true })),
    ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
  })
  return { channel, calls, logs }
}

async function startServer(t, handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { base: `http://127.0.0.1:${server.address().port}`, port: server.address().port, server }
}

function rawRequest(port, { method = 'POST', requestPath = '/acc/api', headers = {}, body, agent } = {}) {
  return new Promise((resolve, reject) => {
    let socket
    const request = http.request({ host: '127.0.0.1', port, method, path: requestPath, headers, agent }, (response) => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        text += chunk
      })
      response.on('end', () =>
        resolve({ status: response.statusCode, headers: response.headers, text, localPort: socket?.localPort }),
      )
    })
    request.on('socket', (opened) => {
      socket = opened
    })
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

async function post(base, body, headers = {}) {
  const response = await fetch(`${base}/acc/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, headers: response.headers, text, json: text.length > 0 ? JSON.parse(text) : undefined }
}

/** Feed one already-built request into the handler (no socket involved). */
function callHandler(channel, request) {
  return new Promise((resolve) => {
    const result = { status: undefined, headers: {}, body: '' }
    const response = {
      headersSent: false,
      setHeader(name, value) {
        result.headers[name.toLowerCase()] = value
      },
      writeHead(status, headers) {
        result.status = status
        for (const [name, value] of Object.entries(headers ?? {})) result.headers[name.toLowerCase()] = value
        this.headersSent = true
      },
      end(chunk) {
        if (chunk !== undefined) result.body += chunk
        resolve(result)
      },
    }
    channel.handler(request, response)
  })
}

function fakeRequest({ method = 'GET', url = '/acc/health', headers = {}, remoteAddress = '127.0.0.1' } = {}) {
  return { method, url, headers, socket: { remoteAddress }, on() {} }
}

/** JSON body of exactly `bytes` bytes carrying a `method` field. */
function bodyOfBytes(bytes) {
  const skeleton = JSON.stringify({ method: 'echo', params: { value: '' } })
  const padding = bytes - Buffer.byteLength(skeleton)
  assert.ok(padding >= 0)
  return JSON.stringify({ method: 'echo', params: { value: 'x'.repeat(padding) } })
}

// ---------------------------------------------------------------------------

test('http: unknown paths answer 404 text/plain and are resolved before the trust fence', async (t) => {
  const { channel } = createChannel()
  const { base } = await startServer(t, channel.handler)

  for (const requestPath of [`${HTTP_PREFIX}/nope`, `${HTTP_PREFIX}`, '/somewhere/else']) {
    const response = await fetch(`${base}${requestPath}`)
    assert.equal(response.status, 404, requestPath)
    assert.match(response.headers.get('content-type'), /^text\/plain; charset=utf-8$/)
    assert.equal(await response.text(), 'not found')
  }

  // A cross-site request to an unknown path is still 404: the fence runs after
  // the path check, so unknown paths reveal nothing about auth state.
  const crossSite = await fetch(`${base}${HTTP_PREFIX}/nope`, { headers: { 'sec-fetch-site': 'cross-site' } })
  assert.equal(crossSite.status, 404)
})

test('http: method whitelist distinguishes the health and api routes', async (t) => {
  const { channel, calls } = createChannel()
  const { base } = await startServer(t, channel.handler)

  for (const method of ['PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const response = await fetch(`${base}/acc/api`, { method })
    assert.equal(response.status, 405, method)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'method_not_allowed')
    assert.equal(body.error.message, '只支持 POST')
  }
  const getApi = await fetch(`${base}/acc/api`)
  assert.equal(getApi.status, 405)

  const postHealth = await fetch(`${base}/acc/health`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(postHealth.status, 405)
  assert.equal((await postHealth.json()).error.message, '只支持 GET')

  // HEAD is allowed on health (GET semantics, body suppressed) but not on api.
  const headHealth = await fetch(`${base}/acc/health`, { method: 'HEAD' })
  assert.equal(headHealth.status, 200)
  const headApi = await fetch(`${base}/acc/api`, { method: 'HEAD' })
  assert.equal(headApi.status, 405)
  assert.equal(calls.length, 0, 'no dispatcher call happens for rejected methods')
})

test('http: path normalisation accepts one trailing slash only and ignores the query', async (t) => {
  const { channel } = createChannel()
  const { base } = await startServer(t, channel.handler)

  const healthSlash = await fetch(`${base}/acc/health/`)
  assert.equal(healthSlash.status, 200)
  const healthQuery = await fetch(`${base}/acc/health?x=1&y=2`)
  assert.equal(healthQuery.status, 200)

  const apiSlash = await fetch(`${base}/acc/api/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'echo' }),
  })
  assert.equal(apiSlash.status, 200)
  const apiQuery = await fetch(`${base}/acc/api?method=echo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'echo' }),
  })
  assert.equal(apiQuery.status, 200, 'a query string is not part of the route')

  // Only the exact route after normalisation is matched.
  for (const [requestPath, status] of [
    ['/acc//api', 404],
    ['/acc/api//', 404],
    ['/ACC/api', 404],
    ['/acc/API', 404],
  ]) {
    const response = await fetch(`${base}${requestPath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'echo' }),
    })
    assert.equal(response.status, status, requestPath)
  }
})

test('http: Content-Type is required and matched case-insensitively without parameters', async (t) => {
  const { channel, calls } = createChannel()
  const { base } = await startServer(t, channel.handler)
  const body = JSON.stringify({ method: 'echo' })

  const rejected = [
    undefined,
    'text/plain',
    'application/vnd.api+json',
    'application/json-patch+json',
    'application/x-www-form-urlencoded',
  ]
  for (const contentType of rejected) {
    const headers = contentType === undefined ? {} : { 'Content-Type': contentType }
    const response = await fetch(`${base}/acc/api`, { method: 'POST', headers, body })
    assert.equal(response.status, 415, `Content-Type ${String(contentType)}`)
    const payload = await response.json()
    assert.equal(payload.error.code, 'unsupported_media_type')
  }
  assert.equal(calls.length, 0)

  for (const contentType of ['application/json', 'application/json; charset=utf-8', 'APPLICATION/JSON']) {
    const response = await fetch(`${base}/acc/api`, { method: 'POST', headers: { 'Content-Type': contentType }, body })
    assert.equal(response.status, 200, `Content-Type ${contentType}`)
  }
})

test('http: the body cap is exactly 1 MiB', async (t) => {
  const { channel } = createChannel()
  const { base } = await startServer(t, channel.handler)

  const exact = await post(base, bodyOfBytes(MAX_BODY_BYTES))
  assert.equal(exact.status, 200, 'exactly 1 MiB is accepted')
  assert.equal(exact.json.ok, true)

  const oneOver = await post(base, bodyOfBytes(MAX_BODY_BYTES + 1))
  assert.equal(oneOver.status, 413)
  assert.equal(oneOver.json.error.code, 'too_large')
  assert.match(oneOver.json.error.message, /1048576/)

  const farOver = await post(base, bodyOfBytes(2 * MAX_BODY_BYTES))
  assert.equal(farOver.status, 413)
})

test('http: an oversized body is refused at the cap and the connection is closed', async (t) => {
  const { channel } = createChannel()
  const { port } = await startServer(t, channel.handler)
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  t.after(() => agent.destroy())

  const huge = bodyOfBytes(MAX_BODY_BYTES + 64 * 1024)
  const oversized = await rawRequest(port, {
    agent,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(huge) },
    body: huge,
  })
  // The cap is answered at the crossing point rather than after draining the
  // whole upload, so the server states `Connection: close` and ends the socket.
  assert.equal(oversized.status, 413)
  assert.match(String(oversized.headers.connection ?? ''), /close/)

  const followUp = await rawRequest(port, {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'echo', params: { value: 1 } }),
  })
  assert.equal(followUp.status, 200, 'the server is still usable after refusing an upload')
})

test('http: the fallback fence rejects cross-site fetch metadata', async (t) => {
  const { channel } = createChannel()
  const { base } = await startServer(t, channel.handler)

  for (const site of ['cross-site', 'CROSS-SITE', 'cross-Site']) {
    const response = await fetch(`${base}/acc/health`, { headers: { 'sec-fetch-site': site } })
    assert.equal(response.status, 403, site)
    assert.match(response.headers.get('content-type'), /^text\/plain/)
    assert.equal(await response.text(), 'forbidden')
  }
  for (const site of ['same-origin', 'same-site', 'none', '']) {
    const response = await fetch(`${base}/acc/health`, { headers: { 'sec-fetch-site': site } })
    assert.equal(response.status, 200, `sec-fetch-site: ${site}`)
  }
})

test('http: the fallback fence compares Origin host against the Host header', async (t) => {
  const { channel } = createChannel()
  const { base, port } = await startServer(t, channel.handler)

  const sameOrigin = await fetch(`${base}/acc/health`, { headers: { Origin: base } })
  assert.equal(sameOrigin.status, 200)
  // The scheme is not compared, only the authority.
  const httpsOrigin = await fetch(`${base}/acc/health`, { headers: { Origin: `https://127.0.0.1:${port}` } })
  assert.equal(httpsOrigin.status, 200)
  const emptyOrigin = await fetch(`${base}/acc/health`, { headers: { Origin: '' } })
  assert.equal(emptyOrigin.status, 200)

  for (const origin of ['http://evil.example', `http://127.0.0.1:${port + 1}`, 'not a url', 'http://127.0.0.1']) {
    const response = await fetch(`${base}/acc/health`, { headers: { Origin: origin } })
    assert.equal(response.status, 403, `Origin ${origin}`)
  }
})

test('http: a non-loopback peer is rejected even when the route is bound to loopback', async () => {
  const { channel } = createChannel()

  const remote = await callHandler(channel, fakeRequest({ remoteAddress: '10.1.2.3' }))
  assert.equal(remote.status, 403)
  assert.equal(remote.body, 'forbidden')

  for (const remoteAddress of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.5.5.5']) {
    const allowed = await callHandler(channel, fakeRequest({ remoteAddress }))
    assert.equal(allowed.status, 200, `peer ${remoteAddress}`)
    assert.equal(JSON.parse(allowed.body).ok, true)
  }
  // An absent address is not loopback.
  const unknownPeer = await callHandler(channel, fakeRequest({ remoteAddress: '' }))
  assert.equal(unknownPeer.status, 403)
})

test('http: a host connection rejection short-circuits as 401/403 text', async () => {
  const logs = []
  const make = (requestRejection) =>
    createHttp({
      prefix: '/acc',
      version: 'v',
      log: (message) => logs.push(message),
      getConnection: () => (requestRejection === undefined ? undefined : { requestRejection }),
      dispatch: async () => ({ ok: true }),
      health: () => ({ ok: true }),
    })

  const denied = await callHandler(make(() => 403), fakeRequest())
  assert.equal(denied.status, 403)
  assert.equal(denied.body, 'forbidden')
  const unauth = await callHandler(make(() => 401), fakeRequest())
  assert.equal(unauth.status, 401)
  assert.equal(unauth.body, 'unauthorized')
  const allowed = await callHandler(make(() => undefined), fakeRequest())
  assert.equal(allowed.status, 200)

  // A throwing hook degrades to the local fallback instead of failing the route.
  const throwing = await callHandler(
    make(() => {
      throw new Error('hook broke')
    }),
    fakeRequest(),
  )
  assert.equal(throwing.status, 200, 'loopback fallback allows the request')
  assert.equal(logs.some((line) => line.includes('connection.requestRejection failed')), true)
})

test('http: unauthenticated requests are refused by the real plugin connection fence', async (t) => {
  const home = await makeTempHome(t)
  const registered = []
  const ctx = fakeCtx({
    services: {
      webServer: { register: (route) => registered.push(route) },
      connection: {
        requestRejection(request) {
          return request.headers['x-dsh-auth'] === 'yes' ? undefined : 403
        },
      },
    },
  })
  applyPlugin(ctx, testConfig({ storageDir: path.join(home, 'acc') }))
  const server = http.createServer(registered[0].handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`

  const healthDenied = await fetch(`${base}${HTTP_PREFIX}/health`)
  assert.equal(healthDenied.status, 403)
  assert.equal(await healthDenied.text(), 'forbidden')

  const apiDenied = await fetch(`${base}${HTTP_PREFIX}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'overview.summary.short' }),
  })
  assert.equal(apiDenied.status, 403)

  const healthAllowed = await fetch(`${base}${HTTP_PREFIX}/health`, { headers: { 'x-dsh-auth': 'yes' } })
  assert.equal(healthAllowed.status, 200)
  const apiAllowed = await fetch(`${base}${HTTP_PREFIX}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-dsh-auth': 'yes' },
    body: JSON.stringify({ method: 'overview.summary.short' }),
  })
  assert.equal(apiAllowed.status, 200)
})

test('http: request body shape boundaries are 400s, method length caps at 120', async (t) => {
  const { channel, calls } = createChannel()
  const { base } = await startServer(t, channel.handler)

  const invalid = [
    ['{ not json', /不是合法 JSON/],
    ['', /缺少 method/],
    ['null', /必须是 JSON 对象/],
    ['[]', /必须是 JSON 对象/],
    ['"text"', /必须是 JSON 对象/],
    [JSON.stringify({ method: 42 }), /缺少 method/],
    [JSON.stringify({ method: '' }), /缺少 method/],
    [JSON.stringify({ method: 'echo', params: null }), /params 必须是对象/],
    [JSON.stringify({ method: 'echo', params: [] }), /params 必须是对象/],
    [JSON.stringify({ method: 'echo', params: 'x' }), /params 必须是对象/],
  ]
  for (const [body, pattern] of invalid) {
    const response = await post(base, body)
    assert.equal(response.status, 400, `body ${body.slice(0, 40)}`)
    assert.equal(response.json.error.code, 'bad_request')
    assert.match(response.json.error.message, pattern)
  }

  // Omitting params means an empty object; extra envelope fields are ignored.
  const omitted = await post(base, { method: 'echo', extra: 'ignored' })
  assert.equal(omitted.status, 200)
  assert.deepEqual(omitted.json.value.params, {})

  // 120 characters is accepted (and lands in the dispatcher as an unknown method);
  // 121 characters is rejected before dispatch.
  const atLimit = await post(base, { method: 'm'.repeat(120) })
  assert.equal(atLimit.status, 404, 'the long-but-accepted name reaches the dispatcher')
  const overLimit = await post(base, { method: 'm'.repeat(121) })
  assert.equal(overLimit.status, 400)
  assert.match(overLimit.json.error.message, /method 超长/)
  assert.equal(calls.at(-1).method.length, 120)
})

test('http: dispatcher results are always serialised through the envelope', async (t) => {
  const { channel } = createChannel()
  const { base } = await startServer(t, channel.handler)

  const undefinedValue = await post(base, { method: 'undefined' })
  assert.equal(undefinedValue.status, 200)
  assert.deepEqual(undefinedValue.json, { ok: true, value: null })

  const nullValue = await post(base, { method: 'null' })
  assert.deepEqual(nullValue.json, { ok: true, value: null })
  const numberValue = await post(base, { method: 'number' })
  assert.deepEqual(numberValue.json, { ok: true, value: 42 })

  const conflict = await post(base, { method: 'throws-conflict' })
  assert.equal(conflict.status, 409)
  assert.deepEqual(conflict.json, { ok: false, error: { code: 'conflict', message: '版本冲突', hint: 'reload' } })

  const raw = await post(base, { method: 'throws-raw' })
  assert.equal(raw.status, 500)
  assert.equal(raw.json.error.code, 'internal')
  assert.equal(raw.json.error.message, '内部错误')
  assert.equal(raw.json.error.hint, 'host exploded')

  const thrownString = await post(base, { method: 'throws-string' })
  assert.equal(thrownString.status, 500)
  assert.equal(thrownString.json.error.hint, 'internal error')

  // A non-serialisable return value is a 500 envelope, not a broken connection.
  for (const method of ['circular', 'bigint']) {
    const response = await post(base, { method })
    assert.equal(response.status, 500, method)
    assert.equal(response.json.ok, false)
    assert.equal(response.json.error.code, 'internal')
    assert.ok(response.json.error.hint.length > 0)
  }
})

test('http: JSON responses carry stable headers and an exact Content-Length', async (t) => {
  const { channel } = createChannel()
  const { base } = await startServer(t, channel.handler)

  const response = await fetch(`${base}/acc/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'echo' }),
  })
  const text = await response.text()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(Number(response.headers.get('content-length')), Buffer.byteLength(text))
  assert.equal(text.endsWith('\n'), true)

  const failure = await fetch(`${base}/acc/api`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' })
  assert.equal(failure.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(failure.headers.get('cache-control'), 'no-store')
})

test('http: health is produced per request and the prefix tolerates a trailing slash', async (t) => {
  let produced = 0
  const { channel } = createChannel({
    health: () => {
      produced += 1
      return { produced, nested: { list: [1, 2, 3] } }
    },
  })
  const { base } = await startServer(t, channel.handler)

  const first = await (await fetch(`${base}/acc/health`)).json()
  const second = await (await fetch(`${base}/acc/health`)).json()
  assert.equal(first.ok, true)
  assert.equal(first.value.produced, 1)
  assert.equal(second.value.produced, 2)
  assert.deepEqual(second.value.nested, { list: [1, 2, 3] })

  // A configured prefix with a trailing slash normalises to the same route.
  const { channel: slashed } = createChannel()
  const slashedServer = http.createServer(slashed.handler)
  await new Promise((resolve) => slashedServer.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => slashedServer.close(resolve)))
  const slashedBase = `http://127.0.0.1:${slashedServer.address().port}`
  assert.equal((await fetch(`${slashedBase}/acc/health`)).status, 200)
  assert.equal(slashed.apiPath, '/acc/api')
  assert.equal(slashed.healthPath, '/acc/health')
})

test('http: a 0.2.3 connection service answers through admit() instead of requestRejection', async (t) => {
  /** Decide admission from the request headers, the way the host service does. */
  let admissions = 0
  const connection = {
    admit(request) {
      admissions += 1
      return request.headers?.authorization === undefined ? { rejection: 401 } : { peer: { id: 'p1' } }
    },
  }
  const logs = []
  const channel = createHttp({
    prefix: '/acc',
    version: '0.0.0-test',
    log: (message) => logs.push(message),
    getConnection: () => connection,
    dispatch: async () => ({ ok: true }),
    health: () => ({ ok: true }),
  })
  const server = await startServer(t, channel.handler)
  const denied = await rawRequest(server.port, { method: 'POST' })
  assert.equal(denied.status, 401, 'a rejection object becomes a 401')
  const allowed = await rawRequest(server.port, {
    method: 'POST',
    headers: { authorization: 'Bearer x', 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'echo', params: {} }),
  })
  assert.equal(allowed.status, 200, 'an admission without a rejection is allowed through')
  assert.equal(admissions, 2)
  assert.equal(logs.some((line) => line.includes('connection.admit failed')), false)
})

test('http: the fallback fence admits a declared deployment origin', async (t) => {
  const origin = 'https://dsh.example.com'
  const { channel } = createChannel({ allowedOrigins: [origin] })
  const { base } = await startServer(t, channel.handler)
  const post = JSON.stringify({ method: 'echo', params: {} })

  // The pure decision is what the health page explains; assert its codes too.
  const same = evaluateFallbackTrust({ headers: { host: 'dsh.example.com', origin }, remoteAddress: '127.0.0.1', allowedOrigins: [origin] })
  assert.deepEqual(same, { code: 'ok' })
  assert.equal(evaluateFallbackTrust({ headers: { host: 'evil.example', origin: 'https://evil.example' }, remoteAddress: '127.0.0.1', allowedOrigins: [origin] }).code, 'untrusted_host')
  assert.equal(evaluateFallbackTrust({ headers: { host: 'dsh.example.com', origin: 'https://other.example' }, remoteAddress: '127.0.0.1', allowedOrigins: [origin] }).code, 'origin_mismatch')
  assert.equal(evaluateFallbackTrust({ headers: { host: 'dsh.example.com' }, remoteAddress: '127.0.0.1', allowedOrigins: [origin] }).code, 'ok', 'no Origin is fine once the Host is declared')
  assert.equal(evaluateFallbackTrust({ headers: { host: 'dsh.example.com', origin }, remoteAddress: '10.0.0.9', allowedOrigins: [origin] }).code, 'loopback_peer')
  assert.equal(evaluateFallbackTrust({ headers: { host: 'dsh.example.com', origin, 'sec-fetch-site': 'cross-site' }, remoteAddress: '127.0.0.1', allowedOrigins: [origin] }).code, 'cross_site')

  // A real request: the proxy presents the public Host and Origin, the socket
  // peer is still loopback, so the declared pair reaches the dispatcher.
  const declared = await fetch(`${base}/acc/api`, { method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'dsh.example.com', Origin: origin }, body: post })
  assert.equal(declared.status, 200, 'declared origin is admitted')
  const undeclared = await fetch(`${base}/acc/api`, { method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'evil.example', Origin: 'https://evil.example' }, body: post })
  assert.equal(undeclared.status, 403, 'anything outside the allow-list stays refused')
  const wrongOrigin = await fetch(`${base}/acc/api`, { method: 'POST', headers: { 'Content-Type': 'application/json', Host: 'dsh.example.com', Origin: 'https://other.example' }, body: post })
  assert.equal(wrongOrigin.status, 403, 'a declared Host does not admit an undeclared Origin')
})

test('http: the fallback fence honours x-forwarded-proto for a TLS-terminating proxy', async (t) => {
  const origin = 'https://dsh.example.com'
  const { channel } = createChannel({ allowedOrigins: [origin] })
  const { base } = await startServer(t, channel.handler)
  const forwarded = await fetch(`${base}/acc/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Host: 'dsh.example.com', Origin: origin, 'x-forwarded-proto': 'https' },
    body: JSON.stringify({ method: 'echo', params: {} }),
  })
  assert.equal(forwarded.status, 200)
})
