import test from 'node:test'
import assert from 'node:assert/strict'
import { createMediaWarmup, mediaWarmupOrigin } from '../public/v3/media-warmup.js'
import { publicDirectMediaEndpoint } from '../identity/direct-call-service.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))
const url = 'wss://rtc.example.com'
test('warmup accepts secure origins only, never credentials or room details', () => {
  assert.equal(mediaWarmupOrigin(url), 'https://rtc.example.com')
  assert.equal(mediaWarmupOrigin('ws://localhost:7880'), 'http://localhost:7880')
  for (const bad of ['ws://rtc.example.com', 'wss://a:b@rtc.example.com', url+'/room', url+'?token=x', url+'#token', 'https://rtc.example.com', undefined]) {
    assert.equal(mediaWarmupOrigin(bad), null)
  }
})
test('warmup is rate-limited, anonymous, does not join or wait, and expires', async () => {
  let time = 100
  let calls = []
  const warmup = createMediaWarmup({ now: () => time, fetcher: async (...args) => { calls.push(args); return {} } })
  assert.equal(warmup.start(undefined), undefined)
  assert.equal(warmup.start(url), undefined)
  warmup.start(url)
  assert.deepEqual(warmup.snapshot(url), {status:'pending', age:0, duration:undefined})
  await tick()
  assert.equal(calls.length, 1)
  const [origin, init] = calls[0]
  assert.equal(origin, 'https://rtc.example.com')
  assert.equal(init.method, 'HEAD')
  assert.equal(init.credentials, 'omit')
  assert.equal(init.redirect, 'error')
  assert.equal(init.referrerPolicy, 'no-referrer')
  assert.equal(init.body, undefined)
  assert.equal(init.headers, undefined)
  assert.equal(warmup.snapshot(url).status, 'transport reached')
  time += 44_999
  warmup.start(url)
  await tick()
  assert.equal(calls.length, 1)
  time++
  assert.equal(warmup.snapshot(url), null)
  warmup.start(url)
  await tick()
  assert.equal(calls.length, 2)
  warmup.reset()
  assert.equal(warmup.snapshot(url), null)
})
test('a failed warmup is nonfatal, reset aborts outstanding probe', async () => {
  let signal
  const warmup = createMediaWarmup({ fetcher: (_, options) => {
    signal = options.signal
    return new Promise((resolve, reject) => signal.addEventListener('abort', reject, {once:true}))
  } })
  warmup.start(url)
  await tick()
  assert.equal(signal.aborted, false)
  warmup.reset()
  assert.equal(signal.aborted, true)
  await tick()
  assert.equal(warmup.snapshot(url), null)
  const failed = createMediaWarmup({ fetcher: async () => { throw new Error('offline') } })
  failed.start(url)
  await tick()
  assert.equal(failed.snapshot(url).status, 'not confirmed')
})
test('server only exposes valid public RTC origin when media admission is enabled', t => {
  const keys = ['LIVEKIT_URL','LIVEKIT_API_KEY','LIVEKIT_API_SECRET','VERCEL','LIVEKIT_STRICT_ADMISSION']
  const env = Object.fromEntries(keys.map(k=>[k,process.env[k]]))
  t.after(()=>keys.forEach(k=>env[k] === undefined ? delete process.env[k] : process.env[k]=env[k]))
  Object.assign(process.env,{ LIVEKIT_URL:url, LIVEKIT_API_KEY:'fixture-key',LIVEKIT_API_SECRET:'fixture-secret',VERCEL:'1',LIVEKIT_STRICT_ADMISSION:'0' })
  assert.equal(publicDirectMediaEndpoint(),null)
  process.env.LIVEKIT_STRICT_ADMISSION='1'
  assert.equal(publicDirectMediaEndpoint(),url)
  process.env.LIVEKIT_URL='wss://rtc.example.com/?token=secret'
  assert.equal(publicDirectMediaEndpoint(),null)
  process.env.LIVEKIT_URL='ws://localhost:7880'
  assert.equal(publicDirectMediaEndpoint(),null)
  process.env.LIVEKIT_URL=url
  delete process.env.LIVEKIT_API_SECRET
  assert.equal(publicDirectMediaEndpoint(),null)
})
