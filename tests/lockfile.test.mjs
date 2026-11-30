/**
 * The cross-process lock protects one shared storage directory from two DSH
 * processes. These cases simulate the second process with a second store on the
 * same root (separate in-process chains, one lock directory) and with raw lock
 * files, including the crash case a lock must survive.
 */
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import { acquireLock, withFileLock } from '../lib/core/lockfile.js'
import { createStore } from '../lib/core/store.js'
import { makeTempHome } from './helpers.mjs'

test('lockfile: a second caller waits and then proceeds', async (t) => {
  const home = await makeTempHome(t)
  const dir = path.join(home, 'locks')
  const order = []
  const release = await acquireLock(dir, 'state')
  const waiting = withFileLock(dir, 'state', async () => {
    order.push('second')
  })
  order.push('first-acquired')
  await new Promise((resolve) => setTimeout(resolve, 30))
  order.push('releasing')
  await release()
  await waiting
  assert.deepEqual(order, ['first-acquired', 'releasing', 'second'])
})

test('lockfile: a stale lock from a crashed process is reclaimed', async (t) => {
  const home = await makeTempHome(t)
  const dir = path.join(home, 'locks')
  await mkdir(dir, { recursive: true })
  const file = path.join(dir, 'state.lock')
  await writeFile(file, '999999 1\n')
  const old = new Date(Date.now() - 60_000)
  await utimes(file, old, old)
  const release = await acquireLock(dir, 'state', { staleMs: 1_000, timeoutMs: 1_000 })
  await release()
  await assert.rejects(() => stat(file), /ENOENT/)
})

test('lockfile: waiting gives up with storage_busy instead of writing blind', async (t) => {
  const home = await makeTempHome(t)
  const dir = path.join(home, 'locks')
  const release = await acquireLock(dir, 'state')
  t.after(release)
  await assert.rejects(
    () => acquireLock(dir, 'state', { timeoutMs: 60, staleMs: 60_000 }),
    (error) => error.code === 'storage_busy' && /PID/.test(error.message),
  )
})

test('lockfile: re-entrant calls for the same section do not deadlock', async (t) => {
  const home = await makeTempHome(t)
  const dir = path.join(home, 'locks')
  const result = await withFileLock(dir, 'state', async () => withFileLock(dir, 'state', async () => 'inner'))
  assert.equal(result, 'inner')
})

test('store: two store instances on one root do not lose a read-modify-write', async (t) => {
  // Two stores model two DSH processes: separate promise chains, one directory.
  const home = await makeTempHome(t)
  const root = path.join(home, 'acc')
  const storeA = createStore({ root, lockTimeoutMs: 5_000 })
  const storeB = createStore({ root, lockTimeoutMs: 5_000 })
  await storeA.updateState((draft) => {
    draft.counter = 0
  })
  await Promise.all(
    Array.from({ length: 20 }, (_unused, index) => (index % 2 === 0 ? storeA : storeB).updateState((draft) => {
      draft.counter = (draft.counter ?? 0) + 1
    })),
  )
  const state = await storeA.readState()
  assert.equal(state.counter, 20, 'every increment survives across both instances')
})

test('store: template writes from two instances keep both writers', async (t) => {
  const home = await makeTempHome(t)
  const root = path.join(home, 'acc')
  const storeA = createStore({ root })
  const storeB = createStore({ root })
  const document = (content) => ({ id: 'cross', category: 'convention', title: { zh: 'x', en: 'x' }, description: { zh: 'x', en: 'x' }, content, createdAt: 'A', updatedAt: 'A' })
  await Promise.all([
    storeA.withLock('templates', () => storeA.writeTemplate('cross', document('# a\n'))),
    storeB.withLock('templates', () => storeB.writeTemplate('cross', document('# b\n'))),
  ])
  const written = JSON.parse(await readFile(path.join(root, 'templates', 'cross.json'), 'utf8'))
  assert.match(written.content, /# [ab]\n/)
  const leftovers = await readdir(path.join(root, 'locks'))
  assert.deepEqual(leftovers, [], 'every lock file was released')
})
