/**
 * Tests for the workspace package module: what a scan selects, what it refuses,
 * and that the archive it builds is a real ZIP.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { createCore, normalizeConfig } from '../lib/core/index.js'
import createWorkspaceModule from '../lib/modules/k-workspace.js'
import { crc32, ZipWriter } from '../lib/core/zip.js'
import { fakeCtx, makeTempHome, testConfig } from './helpers.mjs'

/** A fake host `fs` over a plain tree, mirroring the service's real contract. */
function fakeFs(tree, delayMs = 0) {
  const encoder = new TextEncoder()
  const targets = new Map()
  const target = (value) => ({ path: value })
  const join = (prefix, name) => (prefix.endsWith('/') ? `${prefix}${name}` : `${prefix}/${name}`)
  const walk = (prefix, node) => {
    targets.set(prefix, node)
    if (node.type !== 'directory') return
    for (const [name, child] of Object.entries(node.children)) walk(join(prefix, name), child)
  }
  walk('/', tree)
  return {
    // The fake tree lives at `/`; `/ws` is the root the tests pretend to scan.
    resolve: async (value) => {
      const clean = String(value).replace(/\/+$/u, '')
      if (clean === '' || clean === '/' || clean === '/ws') return target('/')
      throw new Error('ENOENT: no such workspace')
    },
    listDir: async (node) => {
      const entry = targets.get(node.path)
      if (entry === undefined || entry.type !== 'directory') throw new Error('not a directory')
      return Object.entries(entry.children).map(([name, child]) => ({
        name,
        type: child.type === 'directory' ? 'directory' : 'file',
        target: target(join(node.path, name)),
        ...(child.type === 'directory' ? {} : { size: encoder.encode(child.body).length }),
      }))
    },
    readBytes: async (node) => {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs))
      const entry = targets.get(node.path)
      if (entry === undefined || entry.type !== 'file') throw new Error('not a file')
      return encoder.encode(entry.body)
    },
  }
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{ tree?: any, services?: Record<string, any>, delayMs?: number }} [options]
 */
async function build(t, options = {}) {
  const home = await makeTempHome(t)
  const services = { fs: fakeFs(options.tree ?? { type: 'directory', children: {} }, options.delayMs ?? 0), ...(options.services ?? {}) }
  const core = createCore({ ctx: fakeCtx({ services }), config: normalizeConfig(testConfig({ storageDir: path.join(home, 'acc') })), log: { info() {}, warn() {}, error() {} } })
  core.version = '0.0.0-test'
  await core.storage.ensureLayout()
  return { core, module: createWorkspaceModule(core), home, services }
}

const tree = {
  type: 'directory',
  children: {
    'README.md': { type: 'file', body: '# demo\n' },
    src: { type: 'directory', children: { 'a.js': { type: 'file', body: 'export const a = 1\n' } } },
    node_modules: { type: 'directory', children: { dep: { type: 'directory', children: { 'x.js': { type: 'file', body: 'x' } } } } },
    '.git': { type: 'directory', children: { HEAD: { type: 'file', body: 'ref' } } },
  },
}

test('workspace: a scan counts files and reports what it skipped', async (t) => {
  const { module } = await build(t, { tree })
  const summary = await module.methods['workspace.pack.scan']({ root: '/ws' })
  assert.equal(summary.ok, true)
  assert.equal(summary.files, 2, 'README and src/a.js')
  assert.equal(summary.bytes, '# demo\n'.length + 'export const a = 1\n'.length)
  assert.equal(summary.skipped.ignored, 2, 'node_modules and .git are ignored by default')
  assert.equal(summary.truncated, false)
})

test('workspace: the ignore list is honoured and can be cleared', async (t) => {
  const { module } = await build(t, { tree })
  const custom = await module.methods['workspace.pack.scan']({ root: '/ws', ignore: ['src'] })
  // Only src is skipped now: node_modules/.git are walked, which is the point of
  // an explicit list.
  assert.equal(custom.files, 3, 'README, node_modules/dep/x.js and .git/HEAD')
  assert.equal(custom.skipped.ignored, 1)
  const stored = await module.methods['workspace.pack.setIgnore']({ ignore: ['src'] })
  assert.deepEqual(stored.ignore, ['src'])
  const after = await module.methods['workspace.pack.info']({})
  assert.deepEqual(after.ignore, ['src'], 'the saved list is what a later scan uses')
})

test('workspace: roots come from session headers, not from a guess', async (t) => {
  const sessionQuery = {
    listSessions: async () => [
      { header: { id: 's1', cwd: '/ws', updatedAt: 300 } },
      { header: { id: 's2', cwd: '/ws', updatedAt: 100 } },
      { header: { id: 's3', cwd: '/other', updatedAt: 200 } },
      { header: { id: 's4', cwd: 'relative/path', updatedAt: 400 } },
    ],
  }
  const { module } = await build(t, { tree, services: { sessionQuery } })
  const info = await module.methods['workspace.pack.info']({})
  assert.deepEqual(info.roots.map((entry) => entry.path), ['/ws', '/other'])
  assert.equal(info.roots[0].sessions, 2)
  const summary = await module.methods['workspace.summary']({})
  assert.equal(summary.roots, 2)
  assert.equal(summary.root, '/ws')
})

test('workspace: the archive is a ZIP a standard reader accepts', async (t) => {
  const { module, core } = await build(t, { tree })
  const started = await module.methods['workspace.pack.start']({ root: '/ws' })
  assert.equal(started.ok, true)
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = await module.methods['workspace.pack.status']({})
    if (status.job.state === 'ready') break
    if (status.job.state === 'failed') assert.fail(status.job.error)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  const status = await module.methods['workspace.pack.status']({})
  assert.equal(status.job.state, 'ready')
  assert.equal(status.job.files, 2)
  const archive = await readFile(path.join(core.storage.paths.tmp, `pack-${status.job.token}.zip`))
  // Local file header signature, then the end-of-central-directory record.
  assert.equal(archive.readUInt32LE(0), 0x04034b50)
  const end = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  assert.ok(end > 0, 'the archive ends with an EOCD record')
  assert.equal(archive.readUInt16LE(end + 10), 2, 'two entries in the central directory')
  assert.equal(archive.length, status.job.archiveBytes)
})

test('workspace: a refused scan never invents a number', async (t) => {
  const { module } = await build(t, { tree })
  const missing = await module.methods['workspace.pack.scan']({ root: '/nope' })
  assert.equal(missing.ok, false)
  assert.match(String(missing.detail), /无法读取|无法解析/)
})

test('workspace: only one package may run at a time', async (t) => {
  const big = { type: 'directory', children: {} }
  for (let index = 0; index < 40; index += 1) big.children[`f${index}.txt`] = { type: 'file', body: 'x'.repeat(4096) }
  const { module } = await build(t, { tree: big })
  const first = await module.methods['workspace.pack.start']({ root: '/' })
  assert.equal(first.ok, true)
  const second = module.methods['workspace.pack.start']({ root: '/' })
  await assert.rejects(() => second, /已有一个打包任务/)
})

test('zip: the writer matches the standard CRC and round-trips a UTF-8 name', async (t) => {
  assert.equal(crc32(new TextEncoder().encode('123456789')).toString(16), 'cbf43926')
  const writer = new ZipWriter()
  await writer.add('嵌套/文件.txt', new TextEncoder().encode('中文'.repeat(100)))
  const chunks = writer.finish()
  const archive = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
  assert.equal(archive.readUInt32LE(0), 0x04034b50)
  assert.ok(archive.includes(Buffer.from('嵌套/文件.txt', 'utf8')), 'names are stored as UTF-8')
})

test('workspace: the download route refuses a token that is not the finished one', async (t) => {
  const { module } = await build(t, { tree })
  const response = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value
    },
    end() {},
  }
  await module.download({}, response, new URL('http://x/pack?token=nope'))
  assert.equal(response.statusCode, 404)
})

test('workspace: cancelling a build stops it for real and clear drops the cancelled job', async (t) => {
  const big = { type: 'directory', children: {} }
  for (let index = 0; index < 12; index += 1) big.children[`f${index}.txt`] = { type: 'file', body: 'x'.repeat(1024) }
  const { module, core } = await build(t, { tree: big, delayMs: 15 })
  const started = await module.methods['workspace.pack.start']({ root: '/' })
  assert.equal(started.ok, true)
  const cancelled = await module.methods['workspace.pack.cancel']({})
  assert.equal(cancelled.cancelled, true)
  // Let the background loop pass several readBytes awaits: it must never flip
  // the cancelled job back to ready or leave a partial archive behind.
  await new Promise((resolve) => setTimeout(resolve, 250))
  const after = await module.methods['workspace.pack.status']({})
  assert.equal(after.job.state, 'cancelled')
  assert.equal(after.job.files, 0)
  await assert.rejects(() => readFile(path.join(core.storage.paths.tmp, `pack-${started.token}.zip`)))
  const cleared = await module.methods['workspace.pack.clear']({})
  assert.equal(cleared.ok, true)
  assert.equal((await module.methods['workspace.pack.status']({})).job, null)
  // A new job can start immediately after cancel/clear.
  const next = await module.methods['workspace.pack.start']({ root: '/' })
  assert.equal(next.ok, true)
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await module.methods['workspace.pack.status']({})
    if (status.job.state === 'ready') break
    if (status.job.state === 'failed') assert.fail(status.job.error)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.equal((await module.methods['workspace.pack.status']({})).job.state, 'ready')
})

test('workspace: clear refuses an active job instead of dropping its record', async (t) => {
  const big = { type: 'directory', children: {} }
  for (let index = 0; index < 10; index += 1) big.children[`f${index}.txt`] = { type: 'file', body: 'x'.repeat(1024) }
  const { module } = await build(t, { tree: big, delayMs: 15 })
  await module.methods['workspace.pack.start']({ root: '/' })
  await assert.rejects(() => module.methods['workspace.pack.clear']({}), /仍在进行/)
  await module.methods['workspace.pack.cancel']({})
  await new Promise((resolve) => setTimeout(resolve, 200))
})
