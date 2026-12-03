import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { appUrl, newAccount } from './v3-local-client.mjs'

const driver = process.env.PLAYWRIGHT_CORE_PATH
const { chromium } = await import(driver ? pathToFileURL(driver).href : 'playwright-core')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
try {
  const guestSignals = []
  const callers = await Promise.all(['browser-host','browser-guest'].map(newAccount))
  const pages = await Promise.all(callers.map(async (account, index) => {
    const context = await browser.newContext({
      permissions: ['microphone'],
      ...(index && { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }),
    })
    if (index) await context.routeWebSocket(url => url.pathname.startsWith('/rtc'), socket => {
      socket.connectToServer()
      guestSignals.push(socket)
    })
    const page = await context.newPage()
    await page.addInitScript(() => {
      const peers = []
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
  await host.locator('#pun').fill(pun)
  await host.locator('#check').click()
  const begin = Date.now()
  await guest.getByRole('button', { name: 'Accept', exact: true }).click()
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
  await host.getByRole('button', { name: 'Messages', exact: true }).click()
  await host.locator('#messagePun').fill(pun)
  await host.locator('#messageBody').fill('Local two-browser smoke message')
  await host.locator('#messageForm button[type="submit"]').click()
  await guest.getByRole('button', { name: 'Messages', exact: true }).click()
  await guest.getByText('Local two-browser smoke message', { exact: true }).waitFor()
  assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  console.log('PASS sign-in, tab reload, PUN dialing, ringing, accept, audio RTP, mute, hang-up, messages and mobile viewport')
} finally {
  await browser.close()
}
