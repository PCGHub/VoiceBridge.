import assert from 'node:assert/strict'
import { createECDH, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { generateRequestDetails, generateVAPIDKeys } from 'web-push'
import { dispatchPush, pushEndpoint, pushRegistration } from '../identity/push.mjs'

const preferences = { call: true, message: true, missed: true, preview: false, sound: true, vibrate: false }
const endpoint = 'https://fcm.googleapis.com/fcm/send/example'
const curve = createECDH('prime256v1')
curve.generateKeys()
const keys = { p256dh: curve.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') }

test('push input rejects untrusted destinations, malformed keys and expired subscriptions', () => {
  for (const value of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com@127.0.0.1/x',
    'https://fcm.googleapis.com.example.org/x', 'https://updates.push.services.mozilla.com.attacker.test/x',
    'https://[::1]/x', 'https://fcm.googleapis.com/x#secret']) assert.equal(pushEndpoint(value), null)
  for (const value of [endpoint, 'https://web.push.apple.com/QY', 'https://updates.push.services.mozilla.com/wpush/x',
    'https://dm3p.notify.windows.com/w/x']) assert.equal(pushEndpoint(value), value)
  assert.ok(pushRegistration({ endpoint, keys, preferences }))
  assert.equal(pushRegistration({ endpoint, keys: { ...keys, p256dh: Buffer.alloc(65).toString('base64url') }, preferences }), null)
  assert.equal(pushRegistration({ endpoint, keys, preferences, expirationTime: 1 }), null)
  assert.equal(pushRegistration({ endpoint, keys, preferences: { ...preferences, preview: 'false' } }), null)
})

test('VAPID request uses encrypted aes128gcm payload with a stable topic', async () => {
  const id = randomUUID()
  const job = { id, lease: randomUUID(), objectId: id, owner: randomUUID(), kind: 'message', attempts: 1,
    deliver: true, expiresAt: new Date(Date.now() + 180000).toISOString(), endpoint, ...keys }
  const vapid = { ...generateVAPIDKeys(), subject: 'mailto:noreply@example.org' }
  const finish = []
  await dispatchPush(id, {
    enabled: true,
    run: async (op, data) => op === 'v3_push_claim' ? [job] : finish.push(data.p_result),
    send: async (subscription, payload, options) => {
      const encrypted = generateRequestDetails(subscription, payload, { ...options, vapidDetails: vapid })
      assert.equal(encrypted.headers['Content-Encoding'], 'aes128gcm')
      assert.match(encrypted.headers.Authorization, /^vapid /i)
      assert.ok(!encrypted.body.includes(Buffer.from(job.owner)))
      assert.equal(options.topic.length, 32)
    },
  })
  assert.deepEqual(finish, ['done'])
})

test('temporary provider failures retry and invalid subscriptions are removed', async () => {
  const id = randomUUID()
  const expiresAt = new Date(Date.now() + 180000).toISOString()
  const jobs = [429, 410, 503].map((status, index) => ({
    id: randomUUID(), lease: randomUUID(), objectId: id, kind: 'call', expiresAt, attempts: 1,
    endpoint: endpoint + index, deliver: index !== 2, status,
  }))
  const finish = new Map()
  await dispatchPush(id, {
    enabled: true,
    run: async (op, data) => op === 'v3_push_claim' ? jobs : finish.set(data.p_id, data),
    send: async subscription => {
      const job = jobs.find(item => subscription.endpoint === item.endpoint)
      throw Object.assign(new Error('fixture provider response'), { statusCode: job.status, headers: { 'retry-after': '45' } })
    },
  })
  assert.equal(finish.get(jobs[0].id).p_result, 'retry')
  assert.equal(finish.get(jobs[0].id).p_delay, 45)
  assert.equal(finish.get(jobs[1].id).p_result, 'invalid')
  assert.equal(finish.get(jobs[2].id).p_result, 'done')
})

test('worker deduplicates notices, hides private text and opens a scoped call intent', async () => {
  const handlers = new Map()
  const displayed = []
  const opened = []
  const entries = new Set()
  const owner = randomUUID(), id = randomUUID()
  const worker = {
    location: { origin: 'https://voicebridge.example' }, navigator: {},
    registration: { getNotifications: async () => [], showNotification: async (title, options) => displayed.push({ title, ...options }) },
    clients: { matchAll: async () => [], openWindow: async url => opened.push(url) },
    addEventListener: (event, handler) => handlers.set(event, handler),
  }
  runInNewContext(await readFile(new URL('../public/v3/sw.js', import.meta.url), 'utf8'), {
    self: worker, URL, URLSearchParams, Response,
    caches: { open: async name => name === 'voicebridge-push-owner-v1'
      ? { match: async () => new Response(owner) }
      : { match: async id => entries.has(id), put: async id => entries.add(id), keys: async () => [] } },
  })
  async function fire(type, data) {
    let task
    handlers.get(type)({ ...data, waitUntil: promise => { task = promise } })
    await task
  }
  const incoming = { kind: 'call', owner, id, pun: '1234567890', expiresAt: new Date(Date.now() + 30000).toISOString() }
  await Promise.all(Array.from({ length: 3 }, () => fire('push', { data: { json: () => incoming } })))
  assert.equal(displayed.length, 1)
  assert.match(displayed[0].title, /1234567890/)
  assert.equal(displayed[0].actions.map(item => item.action).join(','), 'accept,decline')
  await fire('notificationclick', { action: 'decline', notification: { ...displayed[0], close() {} } })
  assert.equal(new URL(opened[0]).pathname, '/v3/')
  assert.equal(new URLSearchParams(new URL(opened[0]).hash.slice(1)).get('action'), 'decline')
  await fire('push', { data: { json: () => ({ ...incoming, kind: 'message', preview: null }) } })
  assert.equal(displayed[1].body, 'Open PCGH VoiceBridge.')
  await fire('push', { data: { json: () => ({ ...incoming, id: randomUUID(), expiresAt: new Date(1).toISOString() }) } })
  await fire('push', { data: { json: () => ({ ...incoming, id: randomUUID(), owner: randomUUID() }) } })
  assert.equal(displayed.length, 2)
})
