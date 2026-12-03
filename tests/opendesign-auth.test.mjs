/**
 * The OpenDesign sign-in is the CLI's device-authorization protocol, run by the
 * plugin instead of a spawned binary: one browser jump, then a poll. The
 * `deviceSecret` is a bearer-like value for that one authorization, so this file
 * checks both the state machine and the promise that it never leaves the process.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  OPENDESIGN_CONTROL_BASE,
  cancelAuthorization,
  pendingCount,
  pollAuthorization,
  startAuthorization,
} from '../lib/core/opendesign-auth.js'

/** A fetcher that answers from a table and records what it was asked. */
function fetcher(routes) {
  const calls = []
  const get = async (url, options = {}) => {
    calls.push({ url, method: options.method ?? 'GET', headers: options.headers ?? {}, body: options.body ?? null })
    const route = routes[url]
    if (route === undefined) return { status: 404, headers: {}, body: '{"error":"no route"}' }
    const answer = route({ method: options.method ?? 'GET', body: options.body ?? null })
    return { status: answer.status ?? 200, headers: answer.headers ?? {}, body: JSON.stringify(answer.body ?? {}) }
  }
  return { get, calls }
}

const START_URL = `${OPENDESIGN_CONTROL_BASE}/api/v1/cli/device-authorizations`

test('opendesign auth: start keeps the device secret inside the process', async (t) => {
  const { get } = fetcher({
    [START_URL]: () => ({
      body: {
        deviceId: 'dev-1',
        deviceSecret: 'secret-1',
        userCode: '4HYFNA',
        activationUrl: 'https://open-design.ai/cloud/cli/activate?code=4HYFNA',
        pollIntervalSeconds: 2.5,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    }),
  })
  const answer = await startAuthorization({ get, host: 'test-host' })
  assert.equal(answer.ok, true)
  assert.equal(answer.value.userCode, '4HYFNA')
  assert.match(answer.value.activationUrl, /activate/)
  assert.equal(answer.value.intervalSeconds, 2.5)
  assert.equal(JSON.stringify(answer).includes('secret-1'), false, 'the device secret is never returned')
  assert.equal(pendingCount(), 1)
  t.after(() => cancelAuthorization('dev-1'))
})

test('opendesign auth: start refuses an answer without the pieces the flow needs', async () => {
  const { get } = fetcher({ [START_URL]: () => ({ body: { deviceId: 'd', userCode: 'X' } }) })
  const answer = await startAuthorization({ get })
  assert.equal(answer.ok, false)
  assert.equal(answer.code, 'invalid_response')
})

test('opendesign auth: start names an unreachable control plane', async () => {
  const get = async () => {
    throw new Error('ECONNREFUSED')
  }
  const answer = await startAuthorization({ get })
  assert.equal(answer.ok, false)
  assert.equal(answer.code, 'unreachable')
})

test('opendesign auth: polling stays pending, then yields the control key once', async (t) => {
  let approved = false
  const tokenUrl = `${OPENDESIGN_CONTROL_BASE}/api/v1/cli/device-authorizations/dev-2/token`
  const { get, calls } = fetcher({
    [START_URL]: () => ({
      body: {
        deviceId: 'dev-2',
        deviceSecret: 'secret-2',
        userCode: 'CODE',
        activationUrl: 'https://open-design.ai/activate',
        pollIntervalSeconds: 2,
      },
    }),
    [tokenUrl]: () => (approved
      ? { body: { controlKey: 'vela_ctrl_live', user: { email: 'a@b.c', name: 'acc', id: 'u1' } } }
      : { body: { status: 'pending' } }),
  })
  await startAuthorization({ get })
  const first = await pollAuthorization({ get, deviceId: 'dev-2' })
  assert.equal(first.ok, true)
  assert.equal(first.state, 'pending')
  assert.ok(first.expiresInSeconds > 540, String(first.expiresInSeconds))
  approved = true
  const second = await pollAuthorization({ get, deviceId: 'dev-2' })
  assert.equal(second.state, 'authorized')
  assert.equal(second.controlKey, 'vela_ctrl_live')
  assert.equal(second.user.email, 'a@b.c')
  // Only the start call and the token polls carry the secret, and never as JSON to the caller.
  assert.equal(calls.some((call) => call.url === tokenUrl), true)
  assert.equal(pendingCount(), 0, 'an approved authorization leaves the table')
  t.after(() => cancelAuthorization('dev-2'))
})

test('opendesign auth: a denied or expired authorization removes the pending entry', async () => {
  const tokenUrl = `${OPENDESIGN_CONTROL_BASE}/api/v1/cli/device-authorizations/dev-3/token`
  const { get } = fetcher({
    [START_URL]: () => ({ body: { deviceId: 'dev-3', deviceSecret: 's3', userCode: 'C', activationUrl: 'https://x/y' } }),
    [tokenUrl]: () => ({ body: { status: 'denied' } }),
  })
  await startAuthorization({ get })
  const answer = await pollAuthorization({ get, deviceId: 'dev-3' })
  assert.equal(answer.ok, false)
  assert.equal(answer.code, 'authorization_ended')
  assert.match(answer.detail, /denied|重新开始/)
  assert.equal(pendingCount(), 0)
})

test('opendesign auth: an invalid device secret ends the flow instead of polling forever', async () => {
  const tokenUrl = `${OPENDESIGN_CONTROL_BASE}/api/v1/cli/device-authorizations/dev-4/token`
  const { get } = fetcher({
    [START_URL]: () => ({ body: { deviceId: 'dev-4', deviceSecret: 's4', userCode: 'C', activationUrl: 'https://x/y' } }),
    [tokenUrl]: () => ({ status: 401, body: { error: 'invalid_device_secret' } }),
  })
  await startAuthorization({ get })
  const answer = await pollAuthorization({ get, deviceId: 'dev-4' })
  assert.equal(answer.ok, false)
  assert.equal(answer.code, 'authorization_ended')
  assert.equal(pendingCount(), 0)
})

test('opendesign auth: a transport hiccup keeps the authorization alive', async () => {
  const tokenUrl = `${OPENDESIGN_CONTROL_BASE}/api/v1/cli/device-authorizations/dev-5/token`
  let fail = true
  const get = async (url) => {
    if (url === START_URL) {
      return {
        status: 200,
        headers: {},
        body: JSON.stringify({ deviceId: 'dev-5', deviceSecret: 's5', userCode: 'C', activationUrl: 'https://x/y' }),
      }
    }
    if (fail) throw new Error('socket hang up')
    return { status: 200, headers: {}, body: JSON.stringify({ status: 'pending' }) }
  }
  await startAuthorization({ get })
  const answer = await pollAuthorization({ get, deviceId: 'dev-5' })
  assert.equal(answer.ok, true, 'a failed request is not a failed approval')
  assert.equal(answer.state, 'pending')
  fail = false
  const next = await pollAuthorization({ get, deviceId: 'dev-5' })
  assert.equal(next.state, 'pending')
  cancelAuthorization('dev-5')
})

test('opendesign auth: polling an unknown id says so instead of inventing a state', async () => {
  const get = async () => ({ status: 404, headers: {}, body: '{}' })
  const answer = await pollAuthorization({ get, deviceId: 'never-started' })
  assert.equal(answer.ok, false)
  assert.equal(answer.code, 'no_pending')
})
