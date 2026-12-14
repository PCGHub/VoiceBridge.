import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { AuthError } from '../identity/auth.mjs'
import { createDirectCallsHandler } from '../identity/http/direct-calls.js'
import { syncSponsoredCall } from '../identity/sponsored-call.mjs'

const caller = '00000000-0000-4000-8000-000000000001'
const recipient = '00000000-0000-4000-8000-000000000002'
const id = '00000000-0000-4000-8000-000000000003'
const issuer = 'https://voicebridge.example/auth/v1'
const call = { id, caller_id: caller, recipient_id: recipient, state: 'ringing', mode: 'normal' }
const env = {
  VERCEL_ENV: 'preview', ENABLE_NETBRIDGE_CALL_SIMULATION: '1',
  NETBRIDGE_CALL_SIMULATION_DATABASE_URL: 'postgres://netbridge_voicebridge_preview:fixture@db.example/simulator',
  SUPABASE_AUTH_ISSUER: issuer,
}

test('only verified Preview call transitions reach the simulation adapter', async () => {
  const writes = []
  const query = async (sql, values) => writes.push([sql, values])
  await syncSponsoredCall(caller, 'dial', call, { env, query })
  await syncSponsoredCall(recipient, 'decline', { ...call, state: 'declined' }, { env, query })
  await syncSponsoredCall(recipient, 'accept', { ...call, state: 'accepted' }, { env, query })
  await syncSponsoredCall(recipient, 'dial', call, { env, query })
  await syncSponsoredCall(caller, 'heartbeat', call, { env, query })
  await syncSponsoredCall(caller, 'dial', { ...call, mode: 'multilingual' }, { env, query })
  await syncSponsoredCall(caller, 'dial', call, { env: { ...env, VERCEL_ENV: 'production' }, query })
  await syncSponsoredCall(caller, 'dial', call, { env: { ...env, ENABLE_NETBRIDGE_CALL_SIMULATION: '0' }, query })
  await syncSponsoredCall(caller, 'dial', call, {
    env: { ...env, NETBRIDGE_CALL_SIMULATION_DATABASE_URL: 'postgres://postgres:fixture@db.example/simulator' }, query,
  })
  assert.deepEqual(writes.map(([, values]) => values), ['invite', 'cancel', 'cancel'].map(
    op => [issuer, caller, recipient, id, op],
  ))
  assert.ok(writes.every(([sql]) => sql === 'select public.netbridge_apply_voicebridge_simulated_call($1,$2,$3,$4,$5)'))
})

async function dial(handler) {
  const request = new PassThrough()
  request.method = 'POST'
  request.headers = { authorization: 'Bearer fixture' }
  request.end(JSON.stringify({ action: 'dial', pun: '1234567890', caller_id: recipient, id: recipient, balance: 0 }))
  const response = { setHeader() {}, end(body) { this.body = JSON.parse(body) } }
  await handler(request, response)
  return response
}

test('call route uses authoritative participants and preserves call on simulator failure', async t => {
  t.mock.method(console, 'warn', () => {})
  let calls = 0
  let notifications = 0
  const dependencies = {
    mediaEnabled: () => true,
    run: async (actor, operation, args) => {
      calls++
      assert.deepEqual([actor, operation, args], [caller, 'dial', { pun: '1234567890', mode: 'normal' }])
      return { code: 'ok', call }
    },
    notify: callId => { assert.equal(callId, id); notifications++ },
    syncSimulation: (actor, op, record) => syncSponsoredCall(actor, op, record, {
      env,
      query: async (_sql, values) => {
        assert.deepEqual(values, [issuer, caller, recipient, id, 'invite'])
        throw new Error('simulator connection failed')
      },
    }),
  }
  const denied = await dial(createDirectCallsHandler({
    ...dependencies, verify: async () => { throw new AuthError() },
  }))
  assert.equal(denied.statusCode, 401)
  assert.equal(calls, 0)
  const result = await dial(createDirectCallsHandler({
    ...dependencies, verify: async () => ({ id: caller }),
  }))
  assert.equal(result.statusCode, 201)
  assert.deepEqual(result.body, { call })
  assert.equal(notifications, 1)
  assert.equal(console.warn.mock.callCount(), 1)
})
