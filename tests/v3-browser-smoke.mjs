import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { app, appUrl, newAccount, read } from './v3-local-client.mjs'

const driver = process.env.PLAYWRIGHT_CORE_PATH
const { chromium } = await import(driver ? pathToFileURL(driver).href : 'playwright-core')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
try {
  const guestSignals = []
  const callers = await Promise.all(['browser-host','browser-guest'].map(newAccount))
  let allowAcknowledgment
  const acknowledgmentGate = new Promise(resolve => { allowAcknowledgment = resolve })
  const pages = await Promise.all(callers.map(async (account, index) => {
    const context = await browser.newContext({
      permissions: ['microphone'],
      ...(index && { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }),
    })
    if (index) await context.route('**/api/direct-calls', async route => {
      if (route.request().method() === 'POST' && route.request().postDataJSON().action === 'ring_ack') {
        await acknowledgmentGate
      }
      await route.continue()
    })
    if (index) await context.routeWebSocket(url => url.pathname.startsWith('/rtc'), socket => {
      socket.connectToServer()
      guestSignals.push(socket)
    })
    const page = await context.newPage()
    page.setDefaultTimeout(12000)
    page.on("pageerror", error => console.error("Browser script error:", error.message))
    await page.addInitScript(() => {
      const peers = []
      const Audio = window.AudioContext
      window.ringbackTones = []
      window.AudioContext = class extends Audio {
        createOscillator() {
          const tone = super.createOscillator()
          const analyser = this.createAnalyser()
          const signal = new Float32Array(analyser.fftSize)
          const start = tone.start.bind(tone)
          const stop = tone.stop.bind(tone)
          let sample
          tone.start = (...args) => {
            if (tone.frequency.value === 440) {
              tone.connect(analyser)
              sample = { start: this.currentTime, peak: 0 }
              window.ringbackTones.push(sample)
              const interval = setInterval(() => {
                analyser.getFloatTimeDomainData(signal)
                sample.peak = Math.max(sample.peak, ...signal.map(Math.abs))
              }, 20)
              tone.addEventListener('ended', () => {
                clearInterval(interval)
                sample.ended = true
                analyser.disconnect()
              })
            }
            start(...args)
          }
          tone.stop = (when = 0) => {
            if (sample) sample.stop = when || this.currentTime
            stop(when)
          }
          return tone
        }
      }
      window.RTCPeerConnection = class extends window.RTCPeerConnection {
        constructor(...args) { super(...args); peers.push(this) }
      }
      window.audioRtp = async () => {
        const reports = await Promise.all(peers.filter(p => p.connectionState === 'connected').map(p => p.getStats()))
        return reports.flatMap(report => [...report.values()]).filter(row => (row.kind ?? row.mediaType) === 'audio')
      }
      window.hasBidirectionalAudio = async () => {
        const rows = await window.audioRtp()
        return rows.some(row => row.type === 'inbound-rtp' && row.packetsReceived > 0)
          && rows.some(row => row.type === 'outbound-rtp' && row.packetsSent > 0)
      }
    })
    await page.goto(new URL('/v3', appUrl).href)
    await page.locator('#email').fill(account.email)
    await page.locator('#password').fill(account.password)
    await page.locator('#sign-in').click()
    try {
      await page.waitForFunction(() => /^[1-9]\d{9}$/.test(document.getElementById('identity-pun').textContent), null, { timeout: 15000 })
    } catch (error) {
      console.error('Browser account status:', await page.locator('#accountStatus').textContent())
      throw error
    }
    return page
  }))
  const [host, guest] = pages
  const pun = await guest.locator('#identity-pun').textContent()
  await guest.reload()
  await guest.waitForFunction(value => document.getElementById('identity-pun').textContent === value, pun)
  await Promise.all(pages.map(page => page.locator('#enableAudio').click()))
  const dial = async () => {
    if (!(await host.locator('#dial-panel').isVisible())) await host.locator('#dial-shortcut').click()
    await host.locator('#pun').fill(pun)
    await host.locator('#check').click()
  }
  const calling = host.getByText('Calling…', { exact: true })
  const ringing = host.getByText('Ringing…', { exact: true })
  await dial()
  await calling.waitFor()
  await guest.getByText('Incoming call', { exact: true }).waitFor()
  assert.equal(await host.evaluate(() => window.ringbackTones.length), 0)
  allowAcknowledgment()
  await ringing.waitFor()
  await host.waitForFunction(() => window.ringbackTones.filter(tone => tone.ended && tone.peak > 0.1).length >= 2)
  const [first, second] = await host.evaluate(() => window.ringbackTones)
  assert.ok(Math.abs(first.stop - first.start - 0.25) < 0.015)
  assert.ok(Math.abs(second.start - first.stop - 1) < 0.15)
  const stops = async () => {
    await ringing.waitFor({ state: 'hidden' })
    const count = await host.evaluate(() => window.ringbackTones.length)
    await host.waitForFunction(() => window.ringbackTones.every(tone => tone.ended))
    await new Promise(resolve => setTimeout(resolve, 1300))
    assert.equal(await host.evaluate(() => window.ringbackTones.length), count)
  }
  const begin = Date.now()
  await guest.getByRole('button', { name: 'Accept', exact: true }).click()
  await stops()
  await host.getByRole('button', { name: 'Minimize', exact: true }).click()
  assert.equal(await host.locator('#call-panel').evaluate(panel => panel.classList.contains('call-screen-expanded')), false)
  await host.getByRole('button', { name: 'Expand call', exact: true }).click()
  assert.equal(await host.locator('#call-panel').evaluate(panel => panel.classList.contains('call-screen-expanded')), true)
  await Promise.all(pages.map(page => page.waitForFunction(() => window.hasBidirectionalAudio(), null, { timeout: 25_000 })))
  console.log('Both Chromium sessions exchanged real LiveKit RTP, accept-to-detection ms:', Date.now() - begin)
  const payload = page => page.evaluate(async () => (await window.audioRtp()).reduce((total, row) => {
    if (row.type === 'outbound-rtp') total.sent += row.bytesSent ?? 0
    if (row.type === 'inbound-rtp') total.received += row.bytesReceived ?? 0
    return total
  }, { sent: 0, received: 0 }))
  const initial = await Promise.all(pages.map(payload))
  const sampling = Date.now()
  await new Promise(resolve => setTimeout(resolve, 8000))
  const current = await Promise.all(pages.map(payload))
  console.log('RTP payload snapshot (bytes, fixture microphone):', JSON.stringify({
    elapsedMs: Date.now() - sampling,
    participants: current.map((entry, i) => ({
      sent: entry.sent - initial[i].sent, received: entry.received - initial[i].received,
    })),
  }))
  const connections = guestSignals.length
  const interruption = Date.now()
  await guestSignals.at(-1).close({ code: 1011, reason: 'Controlled signaling drop' })
  while (guestSignals.length === connections && Date.now() - interruption < 20_000) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.ok(guestSignals.length > connections)
  await Promise.all(pages.map(page => page.waitForFunction(() => window.hasBidirectionalAudio())))
  console.log('Signal socket drop to reconnection and RTP predicate ms:', Date.now() - interruption)

  await host.locator('#mute-call').click()
  await host.locator('#mute-call[aria-pressed="true"]').waitFor()
  await host.locator('#hang-up').click()
  await guest.locator('#active-call').waitFor({ state: 'hidden' })
  await dial()
  await ringing.waitFor()
  await guest.getByRole('button', { name: 'Decline', exact: true }).click()
  await stops()
  await dial()
  await ringing.waitFor()
  await host.context().setOffline(true)
  await host.waitForFunction(() => !navigator.onLine)
  await host.waitForFunction(() => window.ringbackTones.every(tone => tone.ended))
  const offlineCount = await host.evaluate(() => window.ringbackTones.length)
  await new Promise(resolve => setTimeout(resolve, 1300))
  assert.equal(await host.evaluate(() => window.ringbackTones.length), offlineCount)
  await host.context().setOffline(false)
  await host.waitForFunction(count => window.ringbackTones.length > count, offlineCount)
  await host.getByRole('button', { name: 'Cancel call', exact: true }).click()
  await stops()
  await dial()
  await ringing.waitFor()
  const { calls: records } = await read(await app('/api/direct-calls', { token: callers[1].token }), 200)
  const incoming = records.find(call => call.state === 'ringing')
  execFileSync('docker', ['exec', process.env.V3_TEST_POSTGRES, 'psql', '-U', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-c',
    "UPDATE public.v3_calls SET expires_at = now() - interval '1 second' WHERE state = 'ringing'"])
  await stops()
  await guest.evaluate(entry => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
    data: { type: 'voicebridge-notification', entry },
  })), { kind: 'call', id: incoming.id, owner: incoming.recipient_id, action: 'accept' })
  await guest.getByText('This incoming call is no longer available.', { exact: true }).waitFor()
  console.log('PASS simulated notification click cannot accept an expired call')
  console.log('PASS acknowledged ringback waveform, cadence, repeated calls, answer, decline, offline recovery, cancel and expiry')
  await host.locator('[data-tab="Messages"]').click()
  await host.locator('#messagePun').fill(pun)
  await host.locator('#new-chat button').click()
  await host.locator('#messageBody').fill('Local two-browser smoke message')
  await host.locator('#messageForm button[type="submit"]').click()
  await guest.locator('[data-tab="Messages"]').click()
  await guest.locator('#chat-peers button').filter({ hasText: 'Local two-browser smoke message' }).click()
  await guest.locator('#messageList').getByText('Local two-browser smoke message', { exact: true }).waitFor()
  await guest.locator('#chat-back').click()
  assert.equal(await guest.locator('#messageList').isVisible(), false)
  assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  console.log('PASS sign-in, tab reload, PUN dialing, ringing, accept, audio RTP, mute, hang-up, messages and mobile viewport')
} finally {
  await browser.close()
}
