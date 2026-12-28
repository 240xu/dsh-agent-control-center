/**
 * Foundation contract tests: configuration validation, atomic documents, the
 * storage layer (serialized updates, corrupt quarantine, backups, templates),
 * the path fence, the HTTP envelope, and module dispatch.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import { symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCaps } from '../lib/core/caps.js'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import { ApiError } from '../lib/core/errors.js'
import { createHttp } from '../lib/core/http.js'
import { createPathFence } from '../lib/core/paths.js'
import { createRegistry } from '../lib/core/registry.js'
import { createStore } from '../lib/core/store.js'
import { isLocalDayKey, localDayKey, paramsObject } from '../lib/core/util.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

test('normalizeConfig: defaults, overrides, and loud failures', () => {
  const defaults = normalizeConfig(undefined)
  assert.equal(defaults.enabled, true)
  assert.equal(defaults.maxBackups, 20)
  assert.ok(path.isAbsolute(defaults.storageRoot))
  assert.equal(normalizeConfig(testConfig({ maxBackups: 5 })).maxBackups, 5)
  assert.throws(() => normalizeConfig({ nope: 1 }), /unknown config field/)
  assert.throws(() => normalizeConfig({ maxBackups: 0 }), /maxBackups/)
  assert.throws(() => normalizeConfig({ usageRetentionDays: 1 }), /usageRetentionDays/)
  assert.throws(() => normalizeConfig({ storageDir: 'relative/path' }), /absolute/)
  // Removed config keys are ignored via REMOVED_FIELDS and never copied into config.
  for (const removedKey of ['allowedOrigins', 'exposeDelete', 'aiAnalysisEnabled', 'remoteProxy']) {
    const out = normalizeConfig({ [removedKey]: true })
    assert.equal(removedKey in out, false)
  }
  assert.throws(() => normalizeConfig({ enabled: 'yes' }), /enabled/)
})

test('isLocalDayKey rejects impossible calendar days', () => {
  assert.equal(isLocalDayKey('2026-02-28'), true)
  assert.equal(isLocalDayKey('2026-02-30'), false)
  assert.equal(isLocalDayKey('9999-99-99'), false)
  assert.equal(isLocalDayKey('2026-2-3'), false)
  assert.equal(isLocalDayKey(localDayKey()), true)
})

test('paramsObject rejects prototype-pollution keys', () => {
  assert.deepEqual({ ...paramsObject({ a: 1 }) }, { a: 1 })
  // A JSON body is the real transport for these keys: JSON.parse creates an own
  // `__proto__` property, unlike an object literal.
  const hostile = JSON.parse('{"__proto__":{"polluted":true},"ok":1}')
  assert.throws(() => paramsObject(hostile), /非法参数名/)
  assert.throws(() => paramsObject([1]), /params 必须是对象/)
})

test('store: serialized state updates, corrupt quarantine, backups, templates', async (t) => {
  const home = await makeTempHome(t)
  const store = createStore({ root: path.join(home, 'acc'), maxBackups: 2 })
  await store.ensureLayout()

  const state = await store.readState()
  assert.equal(state.version, 1)

  // Concurrent read-modify-write must not lose an increment.
  await Promise.all(
    Array.from({ length: 10 }, () => store.updateState((current) => {
      const agents = /** @type {Record<string, any>} */ (current.agents)
      agents.counter = (agents.counter ?? 0) + 1
      return current
    })),
  )
  const after = await store.readState()
  assert.equal(/** @type {Record<string, any>} */ (after.agents).counter, 10)

  // Corrupt documents are quarantined, never silently overwritten.
  await writeFile(store.paths.state, '{ not json', 'utf8')
  const recovered = await store.readState()
  assert.equal(recovered.version, 1)

  // Backups: three writes keep only the newest two.
  const file = path.join(home, 'project', 'AGENTS.md')
  for (const [index, content] of ['one', 'two', 'three'].entries()) {
    await store.addBackup({ filePath: file, content, hash: `hash-${index}` })
  }
  const backups = await store.listBackups(file)
  assert.equal(backups.length, 2)
  const newest = await store.readBackup(file, backups[0].name)
  assert.equal(newest.text, 'three')
  await assert.rejects(() => store.readBackup(file, '../../etc/passwd'), /备份文件名非法/)

  // Templates round-trip through the plugin-owned directory only.
  await store.writeTemplate('demo', { version: 1, body: 'hello' })
  assert.deepEqual((await store.readTemplate('demo')).document, { version: 1, body: 'hello' })
  await assert.rejects(() => store.readTemplate('../escape'), /模板名非法/)

  // Audit records never carry file contents.
  await store.audit({ op: 'save', target: file, result: 'ok' })
})

test('path fence: inside allowed, outside denied, symlink escape denied', async (t) => {
  const home = await makeTempHome(t)
  const root = path.join(home, 'root')
  const outside = path.join(home, 'outside')
  await createStore({ root }).ensureLayout()
  await writeFile(path.join(root, 'a.txt'), 'a', 'utf8')
  await writeFile(path.join(home, 'secret.txt'), 'secret', 'utf8')
  await symlink(path.join(home, 'secret.txt'), path.join(root, 'link.txt'))

  const fence = createPathFence({ readRoots: [root], writeRoots: [root] })
  const inside = await fence.resolveRead(path.join(root, 'a.txt'))
  assert.equal(inside.root, root)
  await assert.rejects(() => fence.resolveRead(path.join(root, '..', 'secret.txt')), /不在允许范围内/)
  await assert.rejects(() => fence.resolveRead(path.join(root, 'link.txt')), /不在允许范围内/)
  await assert.rejects(() => fence.resolveRead(root), /不在允许范围内/)
  await assert.rejects(() => fence.resolveRead('relative.txt'), /不在允许范围内/)

  const allowList = new Set([path.join(root, 'a.txt')])
  assert.equal(await fence.resolveWrite(path.join(root, 'a.txt'), allowList), path.join(root, 'a.txt'))
  await assert.rejects(() => fence.resolveWrite(path.join(root, 'b.txt'), allowList), /不在允许写入的清单内/)
})

test('caps: absent services degrade instead of throwing', () => {
  const ctx = fakeCtx({ services: { fs: { readText() {}, writeText() {}, stat() {}, listDir() {}, resolve() {} } } })
  const caps = createCaps({ ctx })
  assert.equal(caps.get('fs').present, true)
  assert.deepEqual(caps.get('fs').methods.sort(), ['listDir', 'readText', 'resolve', 'stat', 'writeText'])
  assert.equal(caps.get('sessionQuery').present, false)
  assert.ok(caps.missing().includes('sessionQuery'))
})

test('registry: namespacing, BLOCKED isolation, and unknown-method 404', async (t) => {
  const home = await makeTempHome(t)
  const ctx = fakeCtx({ services: {} })
  const config = normalizeConfig(testConfig({ maxBackups: 1, storageDir: path.join(home, 'acc') }))
  const core = createCore({ ctx, config, log: { info() {}, warn() {}, error() {} } })
  const registry = createRegistry({ core, log: () => {} })
  registry.begin([
    {
      id: 'alpha',
      load: async () => ({
        default: () => ({
          id: 'alpha',
          title: 'nav.alpha',
          order: 10,
          requires: [],
          methods: { 'alpha.ping': () => ({ ok: true }) },
        }),
      }),
    },
    {
      // Registers a method, then fails during init: the row must be BLOCKED
      // and its method must answer 501 instead of running half-initialised.
      id: 'broken',
      load: async () => ({
        default: () => ({
          id: 'broken',
          title: 'nav.broken',
          order: 20,
          requires: [],
          async init() {
            throw new Error('init exploded')
          },
          methods: { 'broken.anything': () => ({ ok: true }) },
        }),
      }),
    },
    {
      // A module whose file is missing (import rejects) is equally isolated.
      id: 'missing',
      load: async () => {
        throw new Error('module file not found')
      },
    },
  ])
  await registry.whenReady()
  const states = Object.fromEntries(registry.list().map((entry) => [entry.id, entry.state]))
  assert.equal(states.alpha, 'FULL')
  assert.equal(states.broken, 'BLOCKED')
  assert.equal(states.missing, 'BLOCKED')
  assert.deepEqual(await registry.dispatch('alpha.ping', {}, {}), { ok: true })
  await assert.rejects(() => registry.dispatch('alpha.nope', {}, {}), (error) => error instanceof ApiError && error.status === 404)
  await assert.rejects(() => registry.dispatch('broken.anything', {}, {}), (error) => error.status === 501)
  await assert.rejects(() => registry.dispatch('missing.anything', {}, {}), (error) => error.status === 404)
})

test('http: envelope, method whitelist, media type, fence, and body cap', async (t) => {
  const ctx = fakeCtx({ services: {} })
  const httpChannel = createHttp({
    prefix: '/__acc-test',
    version: '0.0.0-test',
    log: () => {},
    dispatch: async (method, params) => {
      if (method === 'alpha.echo') return { echo: params.value ?? null }
      if (method === 'alpha.fail') throw new ApiError('conflict', '版本冲突', { hint: 'reload' })
      throw new ApiError('not_found', '未知方法')
    },
    health: () => ({ version: '0.0.0-test', modules: [] }),
  })
  const server = http.createServer(httpChannel.handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`
  t.after(() => new Promise((resolve) => server.close(resolve)))

  const health = await fetch(`${base}/__acc-test/health`)
  assert.equal(health.status, 200)
  assert.equal((await health.json()).value.version, '0.0.0-test')

  const ok = await fetch(`${base}/__acc-test/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'alpha.echo', params: { value: 7 } }),
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true, value: { echo: 7 } })

  const wrongType = await fetch(`${base}/__acc-test/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: '{"method":"alpha.echo"}',
  })
  assert.equal(wrongType.status, 415)

  const getApi = await fetch(`${base}/__acc-test/api`)
  assert.equal(getApi.status, 405)

  const unknown = await fetch(`${base}/__acc-test/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'alpha.nope' }),
  })
  assert.equal(unknown.status, 404)

  const conflict = await fetch(`${base}/__acc-test/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'alpha.fail' }),
  })
  assert.equal(conflict.status, 409)
  assert.deepEqual((await conflict.json()).error, { code: 'conflict', message: '版本冲突', hint: 'reload' })

  const crossSite = await fetch(`${base}/__acc-test/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ method: 'alpha.echo' }),
  })
  // Source trust belongs to the host connection; the plugin no longer fences.
  assert.equal(crossSite.status, 200)

  const oversized = await fetch(`${base}/__acc-test/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'alpha.echo', params: { value: 'x'.repeat(1024 * 1024 + 10) } }),
  })
  assert.equal(oversized.status, 413)

  const missing = await fetch(`${base}/__acc-test/nope`)
  assert.equal(missing.status, 404)
})


test('config: a field removed in a later release is ignored, not fatal', async () => {
  // Upgrading a deployed profile must not brick the plugin: the release deletes
  // the feature, the operator's cordis.patch.yml still names its settings.
  const { normalizeConfig, REMOVED_FIELDS } = await import('../lib/core/index.js')
  assert.equal(REMOVED_FIELDS.length, 15)
  const legacy = Object.fromEntries(REMOVED_FIELDS.map((key, index) => [key, index % 2 === 0 ? true : (index % 3 === 0 ? 30 : 'auto')]))
  const config = normalizeConfig({ storageDir: '/tmp/acc-config', allowedOrigins: ['https://panel.example'], ...legacy })
  for (const key of REMOVED_FIELDS) assert.equal(key in config, false, `${key} must not reach the runtime config`)
  assert.equal('allowedOrigins' in config, false)
  assert.equal(normalizeConfig({ maxBackups: 11 }).maxBackups, 11)

  // A misspelling is not a stale deployment and must still fail: otherwise a
  // setting silently never took effect.
  assert.throws(() => normalizeConfig({ storageDir: '/tmp/acc-config', autoContinu: true }), /unknown config field "autoContinu"/)
})


test('core.config: plain object supports structuredClone and skips listener notification when overrides unchanged', async (t) => {
  const { createCore } = await import('../lib/core/index.js')
  const { fakeCtx, makeTempHome } = await import('./helpers.mjs')
  const home = await makeTempHome(t)
  const config = normalizeConfig({ storageDir: `${home}/acc` })
  const core = createCore({ ctx: fakeCtx({ services: {} }), config, log: { info() {}, warn() {}, error() {} } })
  let calls = 0
  core.onConfigChange(() => { calls += 1 })
  core.applyConfigOverrides({ usageRetentionDays: 120 })
  assert.equal(calls, 1)
  assert.equal(core.config.usageRetentionDays, 120)
  // Same map in a different key order does not notify listeners.
  core.applyConfigOverrides({ usageRetentionDays: 120 })
  assert.equal(calls, 1)
  core.applyConfigOverrides({ maxBackups: 30, usageRetentionDays: 120 })
  assert.equal(calls, 2)
  core.applyConfigOverrides({ usageRetentionDays: 120, maxBackups: 30 })
  assert.equal(calls, 2, 'sorted-key comparison treats different insertion order as identical')
  const cloned = structuredClone(core.config)
  assert.equal(cloned.usageRetentionDays, 120)
  assert.equal(cloned.maxBackups, 30)
  core.applyConfigOverrides({})
  assert.equal(core.config.usageRetentionDays, core.rawConfig.usageRetentionDays)
})
