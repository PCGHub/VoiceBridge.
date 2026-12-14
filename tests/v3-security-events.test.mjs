import test from 'node:test'
import assert from 'node:assert/strict'
import { createVoiceBridge } from '../server.mjs'
import { recordSecurityEvent } from '../identity/security-events.mjs'

test('security events serialize only allowlisted names and severity', t => {
  const info = t.mock.method(console, 'info', () => {})
  const error = t.mock.method(console, 'error', () => {})
  recordSecurityEvent('call.ended', { token: 'sensitive' })
  recordSecurityEvent('media.cleanup_pending')
  recordSecurityEvent('untrusted diagnostic payload')
  assert.deepEqual(info.mock.calls.map(x => JSON.parse(x.arguments[0])), [
    { component: 'voicebridge', event: 'call.ended', severity: 'info' },
  ])
  assert.deepEqual(error.mock.calls.map(x => JSON.parse(x.arguments[0])), [
    { component: 'voicebridge', event: 'media.cleanup_pending', severity: 'error' },
  ])
})

test('maintenance emits a redacted completion event only after authorization', async t => {
  const secret = 'phase7-local-test-secret-never-use-in-production'
  const info = t.mock.method(console, 'info', () => {})
  const server = createVoiceBridge({ cronSecret: secret })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/maintenance'
    const denied = await fetch(endpoint)
    assert.equal(denied.status, 403)
    assert.equal(info.mock.callCount(), 0)
    const allowed = await fetch(endpoint, { headers: { Authorization: 'Bearer ' + secret } })
    assert.equal(allowed.status, 200)
    assert.equal(info.mock.callCount(), 1)
    assert.deepEqual(JSON.parse(info.mock.calls[0].arguments[0]), {
      component: 'voicebridge', event: 'maintenance.completed', severity: 'info',
    })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
