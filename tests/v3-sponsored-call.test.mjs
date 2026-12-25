import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { createDirectCallsHandler } from '../identity/http/direct-calls.js'
import { reconcileSponsoredCalls } from '../identity/sponsored-call.mjs'

const caller = '00000000-0000-4000-8000-000000000001'
const recipient = '00000000-0000-4000-8000-000000000002'
const id = '00000000-0000-4000-8000-000000000003'
const call = { id, caller_id: caller, recipient_id: recipient, state: 'ringing', mode: 'normal' }
const env = {
  VERCEL_ENV: 'preview', ENABLE_NETBRIDGE_CALL_SIMULATION: '1',
  NETBRIDGE_CALL_SIMULATION_DATABASE_URL: 'postgres://netbridge_voicebridge_preview:fixture@db.example/phase6_acceptance',
  SUPABASE_URL: 'https://voicebridge.example',
  NETBRIDGE_CALL_SIMULATION_ACCEPTANCE_SUPABASE_URL: 'https://voicebridge.example',
}

test('a crash after applying an event leaves it retryable with the same ID', async t => {
  t.mock.method(console, 'warn', () => {})
  let interrupted = true
  let entry = { call_id: id, caller_id: caller, recipient_id: recipient, operation: 'invite', revision: 1 }
  const events = []
  const rpc = async (_base, _key, method, args) => {
    if (method === 'v3_claim_sponsorship') return entry ? [entry] : []
    assert.equal(method, 'v3_ack_sponsorship')
    assert.deepEqual(args, { event_call: id, event_revision: 1 })
    if (interrupted) throw new Error('lost acknowledgment')
    entry = null
  }
  const query = async (_sql, args) => {
    events.push(args)
    return { rows: [{ outcome: 'OK' }] }
  }
  assert.equal(await reconcileSponsoredCalls({ env, rpc, query }), 0)
  interrupted = false
  assert.equal(await reconcileSponsoredCalls({ env, rpc, query }), 1)
  assert.equal(await reconcileSponsoredCalls({ env, rpc, query }), 0)
  assert.deepEqual(events, Array(2).fill(['https://voicebridge.example/auth/v1', caller, recipient, id, 'invite']))
  assert.equal(await reconcileSponsoredCalls({ env: { ...env, VERCEL_ENV: 'production' }, rpc, query }), 0)
})

test('simulator timeout leaves event unacknowledged while an ordinary call completes', async t => {
  t.mock.method(console, 'warn', () => {})
  let failQuery
  let signalStarted
  const started = new Promise(resolve => { signalStarted = resolve })
  const reconciliation = reconcileSponsoredCalls({
    env,
    rpc: async (_base, _key, method) => {
      assert.equal(method, 'v3_claim_sponsorship')
      return [{ call_id: id, caller_id: caller, recipient_id: recipient, operation: 'cancel', revision: 2 }]
    },
    query: async () => new Promise((_, reject) => { failQuery = reject; signalStarted() }),
  })
  await started
  try {
    const handler = createDirectCallsHandler({
      verify: async () => ({ id: caller }), mediaEnabled: () => true,
      run: async () => ({ code: 'ok', call }), notify() {},
    })
    const request = new PassThrough()
    request.method = 'POST'
    request.headers = { authorization: 'Bearer fixture' }
    request.end(JSON.stringify({ action: 'dial', pun: '1234567890' }))
    const response = { setHeader() {}, end(body) { this.body = JSON.parse(body) } }
    await handler(request, response)
    assert.equal(response.statusCode, 201)
    assert.deepEqual(response.body, { call })
  } finally {
    failQuery(new Error('fixture query timeout'))
    assert.equal(await reconciliation, 0)
  }
})

test('overlapping reconcilers can deliver close before an older invitation without losing close', async () => {
  let allowInvite
  let inviteStarted
  const waiting = new Promise(resolve => { inviteStarted = resolve })
  const gate = new Promise(resolve => { allowInvite = resolve })
  const event = { call_id: id, caller_id: caller, recipient_id: recipient }
  const deliveries = []
  const acknowledgments = []
  const run = (operation, revision) => reconcileSponsoredCalls({
    env,
    rpc: async (_base, _key, method, args) => {
      if (method === 'v3_claim_sponsorship') return [{ ...event, operation, revision }]
      acknowledgments.push(args.event_revision)
    },
    query: async (_sql, args) => {
      if (operation === 'invite') { inviteStarted(); await gate }
      deliveries.push(args[4])
      return { rows: [{ outcome: operation === 'invite' ? 'CLOSED' : 'OK' }] }
    },
  })
  const older = run('invite', 1)
  await waiting
  try {
    assert.equal(await run('cancel', 2), 1)
  } finally {
    allowInvite()
    assert.equal(await older, 1)
  }
  assert.deepEqual(deliveries, ['cancel', 'invite'])
  assert.deepEqual(acknowledgments, [2, 1])
})


test('simulation fails closed for shared origins, unscoped databases and non-preview environments', async t => {
  t.mock.method(console, 'warn', () => {})
  const variants = [
    { SUPABASE_URL: 'https://shared.example' },
    { NETBRIDGE_CALL_SIMULATION_ACCEPTANCE_SUPABASE_URL: undefined },
    { NETBRIDGE_CALL_SIMULATION_DATABASE_URL: 'postgres://netbridge_voicebridge_preview:fixture@db.example/neondb' },
    { NETBRIDGE_CALL_SIMULATION_DATABASE_URL: 'postgres://admin:fixture@db.example/phase6_acceptance' },
    { NETBRIDGE_CALL_SIMULATION_DATABASE_URL: 'postgres://netbridge_voicebridge_acceptance_runtime_extra:fixture@db.example/phase6_acceptance' },
    { ENABLE_NETBRIDGE_CALL_SIMULATION: '0' },
    { VERCEL_ENV: 'production' },
  ]
  for (const variant of variants) {
    let attempts = 0
    const fail = () => { attempts++; throw new Error('denied fixture contacted a dependency') }
    assert.equal(await reconcileSponsoredCalls({ env: { ...env, ...variant }, query: fail, rpc: fail }), 0)
    assert.equal(attempts, 0)
  }
})


test('hosted acceptance runtime is an explicitly scoped bridge login', async () => {
  const scoped = { ...env, NETBRIDGE_CALL_SIMULATION_DATABASE_URL: 'postgres://netbridge_voicebridge_acceptance_runtime:fixture@db.example/phase6_acceptance' }
  let queried = 0
  const rpc = async (_base, _key, method) => method === 'v3_claim_sponsorship'
    ? [{ call_id: id, caller_id: caller, recipient_id: recipient, operation: 'cancel', revision: 2 }] : undefined
  const query = async (_sql, _args, url) => {
    assert.equal(new URL(url).username, 'netbridge_voicebridge_acceptance_runtime')
    queried++
    return { rows: [{ outcome: 'OK' }] }
  }
  assert.equal(await reconcileSponsoredCalls({ env: scoped, rpc, query }), 1)
  assert.equal(queried, 1)
})
