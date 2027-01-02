import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { appUrl, assignPun, newAccount, supabaseUrl } from './v3-local-client.mjs'

const driver = process.env.PLAYWRIGHT_CORE_PATH
const { chromium } = await import(driver ? pathToFileURL(driver).href : 'playwright-core')
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
try {
  const [account, another] = await Promise.all(['browser-account', 'browser-contact'].map(newAccount))
  const [pun, anotherPun] = await Promise.all([assignPun(account), assignPun(another)])
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, permissions: ['microphone'] })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))

  async function signIn(email, password, expectedPun) {
    await page.locator('#email').fill(email)
    await page.locator('#password').fill(password)
    await page.locator('#sign-in').click()
    await page.locator('#identity-pun').getByText(expectedPun, { exact: true }).waitFor()
    await page.locator('#enableAudio').click()
  }

  await page.goto(new URL('/v3/', appUrl).href)
  await signIn(account.email, account.password, pun)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const storage = await page.evaluate(() => ({
    tabSession: Boolean(sessionStorage.getItem('pcgh-voicebridge-v3')),
    persistentSession: Boolean(localStorage.getItem('pcgh-voicebridge-v3')),
  }))
  assert.deepEqual(storage, { tabSession: false, persistentSession: true })
  await page.reload()
  await page.locator('#identity-pun').getByText(pun, { exact: true }).waitFor()
  await page.locator('#enableAudio').click()

  await page.getByRole('button', { name: 'Contacts', exact: true }).click()
  await page.locator('#new-contact').click()
  await page.locator('#contact-label').fill('Spanish teammate')
  await page.locator('#contact-pun').fill('+34' + anotherPun)
  await page.locator('#contact-form').getByRole('button', { name: 'Save contact' }).click()
  await page.locator('#contact-list').getByText('Spanish teammate').waitFor()
  await page.locator('#contact-list').getByRole('button', { name: 'Dial' }).click()
  assert.equal(await page.locator('#pun').inputValue(), anotherPun)

  await page.getByRole('button', { name: 'Identity', exact: true }).click()
  await page.locator('#logout').click()
  await page.locator('#sign-in').waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('pcgh-voicebridge-v3') ?? sessionStorage.getItem('pcgh-voicebridge-v3')), null)
  await signIn(another.email, another.password, anotherPun)
  await page.getByRole('button', { name: 'Contacts', exact: true }).click()
  await page.locator('#contact-list').getByText('No contacts yet.').waitFor()
  await page.getByRole('button', { name: 'Identity', exact: true }).click()
  await page.locator('#logout').click()
  await page.locator('#sign-in').waitFor()

  // Use GoTrue's official recovery token on the disposable server. This bypasses
  // only delivery of the email, not verification, reset, or session revocation.
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  assert.ok(serviceKey, 'Run this browser check with the isolated V3 services.')
  const response = await fetch(new URL('/auth/v1/admin/generate_link', supabaseUrl), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + serviceKey, apikey: serviceKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'recovery', email: account.email }),
  })
  assert.equal(response.status, 200)
  const { hashed_token: tokenHash } = await response.json()
  assert.ok(tokenHash)
  const recovery = new URL('/v3/', appUrl)
  recovery.search = new URLSearchParams({ type: 'recovery', token_hash: tokenHash })
  await page.goto(recovery.href)
  await page.locator('#reset-password-form').waitFor()
  assert.equal(new URL(page.url()).searchParams.has('token_hash'), false)
  const replacement = 'Recovered-' + randomUUID()
  await page.locator('#reset-password-new').fill(replacement)
  await page.locator('#reset-password-confirm').fill(replacement)
  await page.locator('#reset-password-form').getByRole('button', { name: 'Update password' }).click()
  await page.getByText('Password updated. Sign in with your new password.').waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('pcgh-voicebridge-v3') ?? sessionStorage.getItem('pcgh-voicebridge-v3')), null)
  await signIn(account.email, replacement, pun)
  assert.deepEqual(errors, [])
  console.log('PASS GoTrue session restoration and account isolation, mobile layout, canonical contacts, password recovery and permanent PUN.')
} finally {
  await browser.close()
}
