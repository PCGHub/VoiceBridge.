import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createVoiceBridge } from '../server.mjs'

async function boot(t) {
  const server = createVoiceBridge({ roomStore: null, azureSpeech: null })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => {
    server.close(resolve)
    server.closeAllConnections()
  }))
  return `http://127.0.0.1:${server.address().port}`
}

test('V3 is mounted independently and preserves the original V2 routes', async t => {
  const base = await boot(t)
  const [v3, index, call, browserAuth] = await Promise.all(
    ['/v3', '/', '/call', '/v3/supabase.js'].map(path => fetch(base + path)),
  )
  for (const response of [v3, index, call, browserAuth]) assert.equal(response.status, 200)
  const [dashboard, legacy, invite, sdk] = await Promise.all([v3.text(), index.text(), call.text(), browserAuth.text()])
  assert.match(dashboard, /VoiceBridge/i)
  assert.match(dashboard, /href="\/"[^>]*>[\s\S]{0,65}(translation|multilingual)/i)
  assert.match(dashboard, /preview/i)
  assert.notEqual(dashboard, legacy)
  assert.equal(legacy, invite)
  assert.ok(sdk.length > 1000)
})

test('the direct dialer and private inboxes require authentication', async t => {
  const base = await boot(t)
  for (const [path, method] of [['direct-calls','POST'], ['direct-media','POST'], ['messages','GET'], ['verification','GET']]) {
    const response = await fetch(`${base}/api/${path}`, {
      method,
      ...(method === 'POST' && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'dial', pun: '+2348161622648' }),
      }),
    })
    assert.equal(response.status, path === 'verification' && !process.env.INTERNAL_VERIFICATION_SECRET ? 503 : 401, path)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    await response.text()
  }
})
