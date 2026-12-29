import assert from 'node:assert/strict'
import { test } from 'node:test'
import { listSessionsBounded } from '../lib/core/session-list.js'

test('listSessionsBounded: concurrent callers share one listing, timeout rejects cleanly, and late completion fills memo', async () => {
  let calls = 0
  let release = null
  const service = {
    listSessions() {
      calls += 1
      return new Promise((resolve) => {
        release = () => resolve([{ header: { id: 's1' } }])
      })
    },
  }

  const p1 = listSessionsBounded(service, { timeoutMs: 100, ttlMs: 60_000 })
  const p2 = listSessionsBounded(service, { timeoutMs: 100, ttlMs: 60_000 })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(calls, 1, 'concurrent callers must share one underlying listSessions call')

  await assert.rejects(p1, (err) => err.code === 'timeout')
  await assert.rejects(p2, (err) => err.code === 'timeout')

  // Background listing finishes after callers timed out -> seeds memo
  release()
  await new Promise((resolve) => setTimeout(resolve, 20))
  const cached = await listSessionsBounded(service, { timeoutMs: 100, ttlMs: 60_000 })
  assert.equal(cached.length, 1)
  assert.equal(cached[0].header.id, 's1')
  assert.equal(calls, 1, 'memo serves subsequent call without starting another listing')
})

test('listSessionsBounded: isolates cache per service instance and honors short fast responses', async () => {
  let callsA = 0
  const a = { async listSessions() { callsA += 1; return [1, 2, 3] } }
  const b = { async listSessions() { return [] } }
  const r1 = await listSessionsBounded(a, { timeoutMs: 500, ttlMs: 60_000 })
  const r2 = await listSessionsBounded(a, { timeoutMs: 500, ttlMs: 60_000 })
  assert.deepEqual(r1, [1, 2, 3])
  assert.deepEqual(r2, [1, 2, 3])
  assert.equal(callsA, 1)
  const rb = await listSessionsBounded(b, { timeoutMs: 500, ttlMs: 60_000 })
  assert.deepEqual(rb, [])
})
