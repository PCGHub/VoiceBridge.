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
  const [v3, index, call, browserAuth, connectivity, warmup] = await Promise.all(
    ['/v3', '/', '/call', '/v3/supabase.js', '/v3/netbridge-connectivity.js', '/v3/media-warmup.js'].map(path => fetch(base + path)),
  )
  for (const response of [v3, index, call, browserAuth, connectivity, warmup]) assert.equal(response.status, 200)
  const [dashboard, legacy, invite, sdk] = await Promise.all([v3.text(), index.text(), call.text(), browserAuth.text()])
  assert.match(dashboard, /VoiceBridge/i)
  assert.match(dashboard, /<button[^>]*id="translated-call"[^>]*>Translated call<\/button>/)
  assert.match(dashboard, /<dialog id="translation-setup"/)
  assert.match(dashboard, /preview/i)
  assert.notEqual(dashboard, legacy)
  assert.equal(legacy, invite)
  assert.ok(sdk.length > 1000)
  assert.match(await connectivity.text(), /export function mediaAdvice/)
  assert.match(await warmup.text(), /export function createMediaWarmup/)
})

test('phone-style Recents keeps the identity, keypad and call controls accessible', async t => {
  const base = await boot(t)
  const html = await (await fetch(base + '/v3')).text()
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1])
  assert.equal(new Set(ids).size, ids.length, 'UI IDs must be unique')
  assert.ok(html.indexOf('id="recent-panel"') < html.indexOf('id="dial-panel"'))
  assert.match(html, /id="dial-panel" hidden/)
  assert.match(html, /id="dial-shortcut"[^>]+aria-controls="dial-panel"[^>]+aria-expanded="false"/)
  assert.match(html, /data-recent-filter="all" aria-pressed="true"/)
  assert.match(html, /data-recent-filter="missed" aria-pressed="false"/)
  assert.match(html, /id="recent-search"/)
  assert.match(html, /id="recent-detail"/)
  assert.match(html, /id="dial-number-actions"[^>]*hidden/)
  assert.match(html, /<dialog id="contact-editor"/)
  for (const key of ['dial-create-contact','dial-add-existing','dial-send-message','contact-label','contact-last-name','contact-pun','contact-save','new-contact']) assert.ok(ids.includes(key), key)
  const editor = await fetch(base + '/v3/contact-editor.js')
  assert.equal(editor.status, 200)
  assert.match(await editor.text(), /export function applyContactSave/)
  for (const key of ['identity-pun','pun','check','translated-call','call-panel','hang-up','contacts-panel','messagePanel','identity-panel']) {
    assert.ok(ids.includes(key), key)
  }
  assert.deepEqual([...html.matchAll(/data-digit="([^"]+)"/g)].map(m => m[1]), ['1','2','3','4','5','6','7','8','9','+','0'])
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

test('V3 identity bootstrap keeps both routes and reports safe deployment errors', async t => {
  const names = ['SUPABASE_URL', 'SUPABASE_PUBLISHABLE_KEY', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']
  const previous = names.map(name => process.env[name])
  t.after(() => names.forEach((name, index) => {
    if (previous[index] === undefined) delete process.env[name]
    else process.env[name] = previous[index]
  }))
  const base = await boot(t)
  const config = path => fetch(base + path)
  process.env.SUPABASE_URL = 'https://voicebridge-fixture.supabase.co'
  delete process.env.SUPABASE_ANON_KEY
  delete process.env.SUPABASE_PUBLISHABLE_KEY
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_fixture'
  const missing = await config('/api/v3/identity-config')
  assert.equal(missing.status, 503)
  assert.equal((await missing.json()).code, 'VOICEBRIDGE_AUTH_PUBLIC_KEY_MISSING')

  process.env.SUPABASE_PUBLISHABLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY
  const invalid = await config('/api/v3/identity-config')
  assert.equal(invalid.status, 503)
  assert.deepEqual(await invalid.json(), {
    code: 'VOICEBRIDGE_AUTH_PUBLIC_KEY_INVALID', error: 'Account service unavailable.',
  })

  process.env.SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_fixture'
  for (const path of ['/api/v3/identity-config', '/api/identity-config']) {
    const response = await config(path)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const payload = await response.json()
    assert.equal(payload.url, process.env.SUPABASE_URL)
    assert.equal(payload.key, 'sb_publishable_fixture')
  }
})
