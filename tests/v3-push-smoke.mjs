import assert from 'node:assert/strict'
import { createECDH, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { app, assignPun, newAccount, provider, read } from './v3-local-client.mjs'
import { createPrivateRpc } from '../identity/private-rpc.mjs'
import { dispatchPush, pushRegistration } from '../identity/push.mjs'

const [alice, bob] = await Promise.all(['push-a', 'push-b'].map(newAccount))
bob.pun = await assignPun(bob)
await assignPun(alice)
const run = createPrivateRpc({ url: process.env.SUPABASE_URL, serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY })
const prefs = { call: true, message: true, missed: true, preview: false, sound: true, vibrate: false }
const curve = createECDH('prime256v1')
curve.generateKeys()
const device = (endpoint, preferences = prefs) => pushRegistration({
  endpoint: 'https://fcm.googleapis.com/fcm/send/' + endpoint,
  keys: { p256dh: curve.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') },
  preferences,
})

const register = (who, data) => run('v3_push_device', { p_owner: who.id, p_action: 'register', p_data: data })
const message = async (key = randomUUID()) => app('/api/messages', {
  token: alice.token, body: { pun: bob.pun, body: 'Private test message', idempotencyKey: key },
})

test('real database isolates devices and delivers one queued message per opted-in device', async () => {
  const first = device('test-private')
  const second = device('test-preview', { ...prefs, preview: true })
  const muted = device('test-muted', { ...prefs, message: false })
  assert.equal((await app('/api/push')).status, 401)
  assert.equal((await app('/api/push', { token: alice.token, body: { action: 'dispatch', endpoint: first.endpoint } })).status, 400)
  assert.equal((await register(bob, first)).status, 'ok')
  assert.equal((await register(bob, second)).status, 'ok')
  assert.equal((await register(bob, muted)).status, 'ok')
  assert.equal((await register(alice, first)).status, 'conflict')
  assert.equal((await app('/api/push', { token: alice.token, body: { action: 'remove', endpoint: first.endpoint } })).status, 200)
  const direct = await provider('/rest/v1/rpc/v3_push_claim', { token: alice.token, body: {} })
  assert.ok(direct.status >= 400)
  const key = randomUUID()
  const { message: saved } = await read(await message(key), 201)
  assert.equal((await message(key)).status, 200)
  const received = []
  const send = async (subscription, payload) => received.push({ endpoint: subscription.endpoint, ...JSON.parse(payload) })
  await Promise.all(Array.from({ length: 3 }, () => dispatchPush(saved.id, { run, send, enabled: true })))
  assert.equal(received.length, 2)
  assert.ok(received.every(payload => payload.owner === bob.id && payload.id === saved.id))
  assert.equal(received.find(payload => payload.endpoint === first.endpoint).preview, null)
  assert.equal(received.find(payload => payload.endpoint === second.endpoint).preview, 'Private test message')
  assert.equal((await app('/api/push', { token: bob.token, body: { action: 'remove', endpoint: first.endpoint } })).status, 200)
  assert.equal((await register(alice, first)).status, 'ok', 'only owner removal releases subscription')
})

test('call push does not acknowledge ringing and missed delivery waits for expiry', async () => {
  const dial = () => app('/api/direct-calls', { token: alice.token, body: { action: 'dial', pun: bob.pun } })
  const { call } = await read(await dial(), 201)
  const kinds = []
  const send = async (_, payload) => kinds.push(JSON.parse(payload).kind)
  await dispatchPush(call.id, { run, send, enabled: true })
  assert.deepEqual(kinds, ['call', 'call'])
  const list = await read(await app('/api/direct-calls', { token: alice.token }), 200)
  assert.equal(list.calls.find(row => row.id === call.id).ringing_ack_at, null)
  assert.equal((await run('v3_push_claim', { p_object: call.id })).length, 0)
  execFileSync('docker', ['exec', process.env.V3_TEST_POSTGRES, 'psql', '-U', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-c',
    `update public.v3_calls set expires_at = now() - interval '1 second' where id = '${call.id}';
      update voicebridge_private.v3_push_jobs set available_at = now() where object_id = '${call.id}' and kind = 'missed';`])
  assert.equal((await app('/api/direct-calls', { token: bob.token, body: { action: 'accept', id: call.id } })).status, 409)
  await dispatchPush(call.id, { run, send, enabled: true })
  assert.deepEqual(kinds, ['call', 'call', 'missed', 'missed'])

  const cancelled = (await read(await dial(), 201)).call
  assert.equal((await app('/api/direct-calls', { token: alice.token,
    body: { action: 'cancel', id: cancelled.id } })).status, 200)
  await dispatchPush(cancelled.id, { run, send, enabled: true })
  assert.deepEqual(kinds, ['call', 'call', 'missed', 'missed'], 'cancelled incoming push is suppressed')
})
