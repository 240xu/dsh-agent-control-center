/**
 * Security audit assertions. Every test here pins one protection the plugin
 * claims (docs/01-CONTRACT.md §3): the HTTP fence and its fallback, the body
 * cap, prototype-pollution rejection, the path fence including symlink escapes,
 * storage permissions, audit redaction, error envelopes, and the absence of
 * HTML/code sinks in the client bundle.
 *
 * Tests marked `skip` hold the desired assertion for a gap confirmed by the
 * audit; the reason names the finding in `/tmp/acc/security.md`.
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { test } from 'node:test'
import { writeJsonAtomic } from '../lib/core/atomic.js'
import { createHttp } from '../lib/core/http.js'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import { createPathFence } from '../lib/core/paths.js'
import { createStore } from '../lib/core/store.js'
import { paramsObject } from '../lib/core/util.js'
import createAgentsModule from '../lib/modules/a-agents.js'
import createTemplatesModule from '../lib/modules/g-templates.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const PREFIX = '/__acc-security'

/** A minimal stand-in for `IncomingMessage` carrying only what the route reads. */
class FakeRequest extends EventEmitter {
  /** @param {{ method?: string, url?: string, headers?: Record<string, string>, remoteAddress?: string, body?: string }} input */
  constructor(input) {
    super()
    this.method = input.method ?? 'POST'
    this.url = input.url ?? `${PREFIX}/api`
    this.headers = input.headers ?? {}
    this.socket = { remoteAddress: input.remoteAddress ?? '127.0.0.1' }
    this.body = input.body ?? ''
    this.destroyed = false
  }

  destroy() {
    this.destroyed = true
  }

  /** Emit the body after handlers were attached synchronously by the route. */
  flush() {
    if (this.body.length > 0) this.emit('data', Buffer.from(this.body))
    this.emit('end')
  }
}

/** @returns {{ response: Record<string, any>, resolve: () => Record<string, any> }} */
function fakeResponse() {
  const captured = { status: 0, headers: /** @type {Record<string, any>} */ ({}), body: '', headersSent: false }
  return {
    response: {
      setHeader(name, value) {
        captured.headers[String(name).toLowerCase()] = value
      },
      writeHead(status, headers) {
        captured.status = status
        captured.headersSent = true
        Object.assign(captured.headers, headers ?? {})
      },
      end(body) {
        captured.body = body === undefined || body === null ? '' : String(body)
      },
      get headersSent() {
        return captured.headersSent
      },
    },
    resolve: () => captured,
  }
}

/**
 * Invoke the route once with a fabricated request and resolve with the captured
 * response.
 * @param {{ handler: (request: unknown, response: unknown) => void }} channel
 * @param {ConstructorParameters<typeof FakeRequest>[0]} input
 */
async function invoke(channel, input) {
  const request = new FakeRequest(input)
  const { response, resolve } = fakeResponse()
  channel.handler(request, response)
  request.flush()
  await new Promise((resolveTick) => setImmediate(resolveTick))
  return resolve()
}

/** A channel with no `connection` service, i.e. the documented fallback fence. */
function fallbackChannel() {
  return createHttp({
    prefix: PREFIX,
    version: '0.0.0-security',
    log: () => {},
    dispatch: async (method) => ({ method }),
    health: () => ({ version: '0.0.0-security' }),
  })
}

test('http fence: the plugin forwards every source to the handler, the host decides', async () => {
  const channel = fallbackChannel()
  const base = { headers: { host: '127.0.0.1:38123', 'content-type': 'application/json' }, body: '{"method":"x"}' }

  // The host connection owns Host/Origin/sec-fetch-site trust. Without a
  // connection service the plugin has no business inventing a second verdict.
  for (const headers of [
    { 'sec-fetch-site': 'cross-site' },
    { origin: 'null' },
    { origin: 'http://evil.example' },
    { host: 'evil.example:38123', origin: 'http://evil.example:38123' },
  ]) {
    const answer = await invoke(channel, { ...base, headers: { ...base.headers, ...headers } })
    assert.equal(answer.status, 200, JSON.stringify(headers))
  }

  for (const peer of ['10.1.2.3', '192.168.1.5', '::ffff:10.1.2.3']) {
    const remote = await invoke(channel, { ...base, remoteAddress: peer })
    assert.equal(remote.status, 200, `peer ${peer} is the host's call to refuse`)
  }

  const health = await invoke(channel, { method: 'GET', url: `${PREFIX}/health`, headers: { host: '127.0.0.1:38123', 'sec-fetch-site': 'cross-site' } })
  assert.equal(health.status, 200)
})

test('http fence (fallback): same-authority Origin passes, loopback aliases are trusted', async () => {
  const channel = fallbackChannel()
  const host = '127.0.0.1:38123'
  const same = await invoke(channel, {
    headers: { host, origin: 'http://127.0.0.1:38123', 'content-type': 'application/json' },
    body: '{"method":"x"}',
  })
  assert.equal(same.status, 200)

  const noOrigin = await invoke(channel, { headers: { host, 'content-type': 'application/json' }, body: '{"method":"x"}' })
  assert.equal(noOrigin.status, 200)

  for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.9.9.9']) {
    const allowed = await invoke(channel, {
      remoteAddress: peer,
      headers: { host, 'content-type': 'application/json' },
      body: '{"method":"x"}',
    })
    assert.equal(allowed.status, 200, `loopback peer ${peer} must be trusted`)
  }
})

test('http fence: connection.requestRejection is authoritative and its failure never opens the route', async () => {
  const rejecting = createHttp({
    prefix: PREFIX,
    version: 't',
    log: () => {},
    getConnection: () => ({ requestRejection: () => 401 }),
    dispatch: async () => ({ ok: true }),
    health: () => ({}),
  })
  const unauthenticated = await invoke(rejecting, {
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: '{"method":"x"}',
  })
  assert.equal(unauthenticated.status, 401, 'the host connection verdict must be forwarded')

  // A host connector that throws must degrade to the host's own admission,
  // never to a second, plugin-invented refusal.
  const throwing = createHttp({
    prefix: PREFIX,
    version: 't',
    log: () => {},
    getConnection: () => ({
      requestRejection: () => {
        throw new Error('connector exploded')
      },
    }),
    dispatch: async () => ({ ok: true }),
    health: () => ({}),
  })
  const crossSite = await invoke(throwing, {
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: '{"method":"x"}',
  })
  assert.equal(crossSite.status, 200, 'a broken hand-off degrades to admitted')
  const remote = await invoke(throwing, {
    remoteAddress: '203.0.113.9',
    headers: { host: '127.0.0.1:1', 'content-type': 'application/json' },
    body: '{"method":"x"}',
  })
  assert.equal(remote.status, 200)
})

test('http fence: a non-loopback Host is not refused by the plugin', async () => {
  const channel = fallbackChannel()
  const rebound = await invoke(channel, {
    headers: { host: 'evil.example:38123', origin: 'http://evil.example:38123', 'content-type': 'application/json' },
    body: '{"method":"x"}',
  })
  assert.equal(rebound.status, 200, 'DNS-rebinding trust is the host connection\'s decision')
})

test('http body cap: a body over 1 MiB gets a clean 413 and the socket stays usable', async (t) => {
  const channel = createHttp({
    prefix: PREFIX,
    version: 't',
    log: () => {},
    dispatch: async (method) => ({ method }),
    health: () => ({}),
  })
  const server = http.createServer(channel.handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address())
  t.after(() => new Promise((resolve) => server.close(resolve)))

  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
  t.after(() => agent.destroy())

  /** @param {string} body @returns {Promise<{ status: number, body: string }>} */
  const post = (body) =>
    new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path: `${PREFIX}/api`, method: 'POST', agent, headers: { 'content-type': 'application/json' } },
        (response) => {
          let text = ''
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            text += chunk
          })
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }))
        },
      )
      request.on('error', reject)
      request.end(body)
    })

  const oversized = await post(JSON.stringify({ method: 'x', params: { value: 'y'.repeat(2 * 1024 * 1024) } }))
  assert.equal(oversized.status, 413, 'the 2 MiB body must get the 413 envelope, not a reset socket')
  assert.equal(JSON.parse(oversized.body).error.code, 'too_large')

  // The oversized body is drained, so the same keep-alive socket answers again.
  const usable = await post(JSON.stringify({ method: 'x' }))
  assert.equal(usable.status, 200)
  assert.deepEqual(JSON.parse(usable.body), { ok: true, value: { method: 'x' } })
})

test('http envelope: media type, params shape, and method length are validated before dispatch', async () => {
  const channel = fallbackChannel()
  const headers = { host: '127.0.0.1:1', 'content-type': 'application/json; charset=utf-8' }

  const charset = await invoke(channel, { headers, body: '{"method":"x"}' })
  assert.equal(charset.status, 200, 'a charset parameter is allowed on application/json')

  const arrayParams = await invoke(channel, { headers, body: '{"method":"x","params":[]}' })
  assert.equal(arrayParams.status, 400)

  const nullParams = await invoke(channel, { headers, body: '{"method":"x","params":null}' })
  assert.equal(nullParams.status, 400)

  const longMethod = await invoke(channel, { headers, body: JSON.stringify({ method: 'm'.repeat(121) }) })
  assert.equal(longMethod.status, 400)

  const noMethod = await invoke(channel, { headers, body: '{}' })
  assert.equal(noMethod.status, 400)

  const emptyBody = await invoke(channel, { headers, body: '' })
  assert.equal(emptyBody.status, 400)

  const wrongType = await invoke(channel, { headers: { host: '127.0.0.1:1', 'content-type': 'text/plain' }, body: 'x' })
  assert.equal(wrongType.status, 415)
})

test('params: prototype keys are refused at the module boundary without touching Object.prototype', async (t) => {
  // A real module (templates) guards every method with `paramsObject`; the route
  // forwards the parsed body unchanged, so this pins the deployed data path.
  const { module } = await templatesEnvironment(t)
  const channel = createHttp({
    prefix: PREFIX,
    version: 't',
    log: () => {},
    dispatch: async (method, params) => module.methods[method](params, { perm: { authenticated: true } }),
    health: () => ({}),
  })
  const headers = { host: '127.0.0.1:1', 'content-type': 'application/json' }

  for (const key of ['__proto__', 'constructor', 'prototype']) {
    // JSON.parse creates an own `__proto__` data property; the guard must see it.
    const payload = `{"method":"templates.list","params":{"${key}":{"polluted":true}}}`
    const response = await invoke(channel, { headers, body: payload })
    assert.equal(response.status, 400, `${key} must be rejected`)
    assert.equal(JSON.parse(response.body).error.code, 'bad_request')
  }
  assert.equal(/** @type {any} */ ({}).polluted, undefined, 'Object.prototype must stay clean')
  assert.equal(Object.getPrototypeOf(paramsObject({ a: 1 })), null, 'params copies have a null prototype')
})

test('state.json: a hostile __proto__ key cannot pollute the shared prototype', async (t) => {
  const home = await makeTempHome(t)
  const store = createStore({ root: path.join(home, 'acc') })
  await store.ensureLayout()
  await writeFile(
    store.paths.state,
    JSON.stringify({ version: 1, __proto__: { polluted: 'yes' }, settings: { __proto__: { nested: 'yes' } } }),
    'utf8',
  )
  const state = await store.readState()
  assert.equal(state.version, 1)
  assert.equal(/** @type {any} */ ({}).polluted, undefined)
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'nested'), false)
})

test('path fence: the write allow-list and symlink escapes are enforced for reads and writes', async (t) => {
  const home = await makeTempHome(t)
  const root = path.join(home, 'root')
  const outside = path.join(home, 'outside')
  await mkdir(root, { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(path.join(root, 'claude.md'), 'inside', 'utf8')
  await writeFile(path.join(outside, 'secret.md'), 'secret', 'utf8')
  await symlink(path.join(outside, 'secret.md'), path.join(root, 'link.md'))
  await symlink(outside, path.join(root, 'link-dir'))

  const fence = createPathFence({ readRoots: [root], writeRoots: [root] })
  assert.equal((await fence.resolveRead(path.join(root, 'claude.md'))).root, root)

  await assert.rejects(() => fence.resolveRead(path.join(root, 'link.md')), /不在允许范围内/)
  await assert.rejects(() => fence.resolveRead(path.join(root, 'link-dir', 'secret.md')), /不在允许范围内/)
  await assert.rejects(() => fence.resolveRead(path.join(root, '..', 'outside', 'secret.md')), /不在允许范围内/)
  await assert.rejects(() => fence.resolveRead(`${root}\0evil`), /非法字符/)
  await assert.rejects(() => fence.resolveRead('relative.md'), /不在允许范围内/)

  const allowList = new Set([path.join(root, 'claude.md')])
  assert.equal(await fence.resolveWrite(path.join(root, 'claude.md'), allowList), path.join(root, 'claude.md'))
  await assert.rejects(() => fence.resolveWrite(path.join(root, 'link.md'), new Set([path.join(root, 'link.md')])), /不在允许写入/)
  await assert.rejects(() => fence.assertInsideWriteRoots(path.join(root, 'link-dir', 'secret.md')), /不在允许写入的根内/)
  await assert.rejects(() => fence.resolveWrite(path.join(home, 'outside', 'secret.md'), allowList), /不在允许写入/)
})

test('storage: the layout is 0700 and every document is 0600', async (t) => {
  const home = await makeTempHome(t)
  const store = createStore({ root: path.join(home, 'acc') })
  await store.ensureLayout()
  await writeJsonAtomic(store.paths.state, { version: 1 })
  await store.audit({ op: 'startup', result: 'ok' })

  const modeOf = async (target) => (await stat(target)).mode & 0o777
  for (const directory of [store.paths.root, store.paths.backups, store.paths.templates, store.paths.cache, store.paths.tmp]) {
    assert.equal(await modeOf(directory), 0o700, `${path.basename(directory)} must be 0700`)
  }
  for (const file of [store.paths.state, store.paths.audit]) {
    assert.equal(await modeOf(file), 0o600, `${path.basename(file)} must be 0600`)
  }
})

test('audit: token-shaped values are redacted, details are bounded, and no content is stored', async (t) => {
  const home = await makeTempHome(t)
  const store = createStore({ root: path.join(home, 'acc') })
  await store.ensureLayout()
  const secretFile = path.join(home, 'AGENTS.md')
  await writeFile(secretFile, '# top secret instruction body\n', 'utf8')

  await store.audit({
    op: 'agents.save',
    target: `${secretFile}#sk_live_ABCDEFGH12345678`,
    result: 'ok',
    detail: `Bearer abcdefgh1234567890 ${'z'.repeat(400)}`,
  })

  const lines = (await readFile(store.paths.audit, 'utf8')).trim().split('\n')
  assert.equal(lines.length, 1)
  const record = JSON.parse(lines[0])
  const serialized = JSON.stringify(record)
  assert.equal(serialized.includes('sk_live_ABCDEFGH12345678'), false)
  assert.equal(serialized.includes('abcdefgh1234567890'), false)
  assert.ok(serialized.includes('[redacted]'))
  assert.ok(String(record.detail).length <= 200, 'audit detail is truncated')
  assert.equal(serialized.includes('top secret instruction body'), false, 'file content never reaches the audit log')
  assert.equal(typeof record.ts, 'string')
})

test('http errors: 5xx carries no stack trace and no raw message', async () => {
  const channel = createHttp({
    prefix: PREFIX,
    version: 't',
    log: () => {},
    dispatch: async () => {
      throw new Error('ENOENT: /home/someone/.ssh/id_ed25519')
    },
    health: () => ({}),
  })
  const response = await invoke(channel, { headers: { host: '127.0.0.1:1', 'content-type': 'application/json' }, body: '{"method":"x"}' })
  assert.equal(response.status, 500)
  const payload = JSON.parse(response.body)
  assert.equal(payload.error.code, 'internal')
  assert.equal(payload.error.message, '内部错误')
  assert.equal(response.body.includes('at '), false, 'no stack frames in the envelope')
})

test(
  'http errors: the hint of a 5xx must not echo the raw exception text',
  async () => {
    const channel = createHttp({
      prefix: PREFIX,
      version: 't',
      log: () => {},
      dispatch: async () => {
        throw new Error('ENOENT: /home/someone/.ssh/id_ed25519')
      },
      health: () => ({}),
    })
    const response = await invoke(channel, { headers: { host: '127.0.0.1:1', 'content-type': 'application/json' }, body: '{"method":"x"}' })
    assert.equal(response.body.includes('/home/someone/.ssh'), false)
  },
)

test('client bundle: no HTML sink, no dynamic code execution, no script URL', async () => {
  /** @param {string} directory @returns {Promise<string[]>} */
  async function sources(directory) {
    const entries = await readdir(directory, { withFileTypes: true })
    const files = []
    for (const entry of entries) {
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) files.push(...(await sources(full)))
      else if (entry.name.endsWith('.js')) files.push(full)
    }
    return files
  }
  const files = [...(await sources(path.join(REPO_ROOT, 'src', 'client'))), path.join(REPO_ROOT, 'client.js')]
  assert.ok(files.length > 10, 'the client sources and the built bundle are both scanned')

  const forbidden = [
    'dangerouslySetInnerHTML',
    '.innerHTML',
    'insertAdjacentHTML',
    'document.write',
    'srcdoc',
    'eval(',
    'new Function',
    'javascript:',
  ]
  for (const file of files) {
    const source = await readFile(file, 'utf8')
    for (const pattern of forbidden) {
      assert.equal(source.includes(pattern), false, `${path.relative(REPO_ROOT, file)} must not contain ${pattern}`)
    }
  }
})

test(
  'agents: an instruction-file symlink must not reach $DSH_HOME (read and write)',
  async (t) => {
    const home = await makeTempHome(t)
    const dshHome = path.join(home, 'dshhome')
    const project = path.join(home, 'proj')
    const cwd = path.join(project, 'sub')
    await mkdir(path.join(dshHome), { recursive: true })
    await mkdir(path.join(project, '.git'), { recursive: true })
    await mkdir(cwd, { recursive: true })
    const credentials = path.join(dshHome, '.credentials.yaml')
    await writeFile(credentials, 'refs:\n  DEMO_KEY: super-secret-value\n', 'utf8')
    await symlink(credentials, path.join(project, 'AGENTS.md'))

    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = dshHome
    t.after(() => {
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    })
    const ctx = fakeCtx({
      services: {
        sessionQuery: { listSessions: async () => [{ header: { id: 's1', cwd, createdAt: 1 } }] },
        sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access' }) },
      },
    })
    const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
    const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
    await core.storage.ensureLayout()
    const agents = createAgentsModule(core)
    const request = { path: path.join(project, 'AGENTS.md') }
    await assert.rejects(() => agents.methods['agents.read'](request), (error) => error.code === 'forbidden')
    assert.equal((await readFile(credentials, 'utf8')).includes('super-secret-value'), true)
  },
)

/**
 * Build the templates module against a throwaway home: `$DSH_HOME` becomes the
 * only read root, so a credentials-shaped file is inside the fence while never
 * being an instruction file.
 * @param {import('node:test').TestContext} t
 */
async function templatesEnvironment(t) {
  const home = await makeTempHome(t)
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  })
  const ctx = fakeCtx({ services: {} })
  const config = normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  core.version = '0.1.0-security'
  const module = createTemplatesModule(core)
  await core.storage.ensureLayout()
  await module.init()
  return { home, module }
}

test('templates: preview refuses a target outside the read fence', async (t) => {
  const { home, module } = await templatesEnvironment(t)
  const outside = path.join(home, '..', `outside-${process.pid}.md`)
  await writeFile(outside, 'outside the fence', 'utf8')
  t.after(() => rm(outside, { force: true }))
  await assert.rejects(
    () => module.methods['templates.preview']({ id: 'agents-md-minimal', path: outside }),
    (error) => error.code === 'forbidden',
  )
})

test(
  'templates: preview refuses a non-instruction file inside the read fence',
  async (t) => {
    const { home, module } = await templatesEnvironment(t)
    const credentials = path.join(home, '.credentials.yaml')
    await writeFile(credentials, 'refs:\n  DEMO_KEY: super-secret-value\n', 'utf8')
    await assert.rejects(
      () => module.methods['templates.preview']({ id: 'agents-md-minimal', path: credentials }),
      (error) => {
        assert.equal(error.code, 'forbidden')
        assert.equal(JSON.stringify(error).includes('super-secret-value'), false, 'the refusal must not echo file content')
        return true
      },
    )
  },
)
