// Visual and interaction smoke test using only synthetic data and intercepted
// auth/API responses. Never points at a hosted database or media provider.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createVoiceBridge } from '../server.mjs'
import { pathToFileURL } from 'node:url'
const driver = process.env.PLAYWRIGHT_CORE_PATH
const browserModule = await import(driver ? pathToFileURL(driver).href : 'playwright-core')
const { chromium } = browserModule.default ?? browserModule
const server = createVoiceBridge({ roomStore: null, azureSpeech: null })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + server.address().port
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
})
try {
  const owner = '10000000-0000-4000-8000-000000000001'
  const now = Date.now()
  const calls = [
    { id: '1', peerPun: '2000000001', recipient_id: owner, state: 'ended', created_at: new Date(now - 60_000).toISOString(), accepted_at: new Date(now - 60_000).toISOString(), ended_at: new Date(now - 1000).toISOString(), mode: 'normal' },
    { id: '2', peerPun: '2000000002', recipient_id: owner, state: 'missed', created_at: new Date(now - 3600_000).toISOString(), mode: 'normal' },
    { id: '3', peerPun: '2000000003', recipient_id: 'other', state: 'ended', created_at: new Date(now - 86400_000).toISOString(), mode: 'normal' },
    { id: '4', peerPun: '2000000004', recipient_id: 'other', state: 'declined', created_at: new Date(now - 86400_000*2).toISOString(), mode: 'normal' },
    { id: '5', peerPun: '2000000005', recipient_id: owner, state: 'ended', created_at: new Date(now - 86400_000*3).toISOString(), mode: 'normal' },
  ]
  const contacts = [{contact_pun:'2000000001',contact_name:'Amara'}, {contact_pun:'2000000002',contact_name:'Chidi'}, {contact_pun:'2000000003',contact_name:'Team Lead'}, {contact_pun:'2000000004',contact_name:'Samuel'}, {contact_pun:'2000000005',contact_name:'Nora'}]
  const sdk = `window.supabase={createClient(){
    let session={user:{id:${JSON.stringify(owner)},email:"example@example.test"},access_token:"fixture-only"};
    let callback;
    const result=()=>({data:{session},error:null});
    const auth={onAuthStateChange(cb){callback=cb;queueMicrotask(()=>cb("INITIAL_SESSION",session));},initialize:async()=>({error:null}),getSession:async()=>result(),refreshSession:async()=>result(),signOut:async()=>{session=null; callback?.("SIGNED_OUT",session); return {error:null};}};
    return {auth,from(table){return {select(){return this},eq(){return this},limit:async()=>({data:${JSON.stringify(contacts)},error:null}),maybeSingle:async()=>({data:null,error:null}),upsert:async()=>({data:[],error:null})}}};
  }};`
  for (const size of [{width:360,height:800},{width:390,height:844},{width:1280,height:900}]) {
    const context = await browser.newContext({ viewport:size, isMobile:size.width<600, hasTouch:size.width<600, permissions:['microphone'] })
    const page = await context.newPage()
    const errors = []
    let mutations=0
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (url.origin !== base) return route.abort()
      if (url.pathname === '/v3/supabase.js') return route.fulfill({contentType:'text/javascript',body:sdk})
      if (!url.pathname.startsWith('/api/')) return route.continue()
      const reply = body => route.fulfill({json:body})
      if (url.pathname === '/api/v3/identity-config') return reply({url:base,key:'fixture',directVoice:false,directMultilingual:false})
      if (url.pathname === '/api/identity') {
        const body = route.request().postDataJSON()
        return reply({pun:body.action==='lookup' ? body.pun : '1000000001'})
      }
      if (url.pathname === '/api/direct-calls' && route.request().method()==='GET') return reply({calls})
      if (url.pathname === '/api/messages') return reply({messages:[],nextCursor:null})
      if (url.pathname === '/api/push') return reply({publicKey:null})
      if (url.pathname === '/api/verification') return reply({challenges:[]})
      mutations++
      return route.fulfill({status:403,json:{error:'Fixture blocks unexpected API'} })
    })
    await page.goto(base + '/v3/')
    await page.waitForFunction(() => document.getElementById('identity-pun').textContent === '1000000001')
    await page.locator('#enableAudio').click()
    await page.locator('#calling-setup').waitFor({state:'hidden'})
    await page.locator('#recent-list .recent-row').first().waitFor()
    await page.getByRole('button',{name:/Amara/}).waitFor()
    assert.equal(await page.locator('#dial-panel').isVisible(), false)
    assert.equal(await page.locator('#recent-list .recent-row').count(), 5)
    await page.getByRole('button',{name:'Missed Calls',exact:true}).click()
    assert.equal(await page.locator('#recent-list .recent-row').count(), 1)
    assert.equal(await page.locator('#recent-list .recent-row[data-missed]').count(), 1)
    await page.getByRole('button',{name:'All',exact:true}).click()
    await page.locator('#recent-search-toggle').click()
    await page.locator('#recent-search').fill('Samuel')
    assert.equal(await page.locator('#recent-list .recent-row').count(), 1)
    await page.locator('#recent-search').fill('not-present')
    await page.getByText('No matching calls.',{exact:true}).waitFor()
    await page.locator('#recent-search-toggle').click()
    assert.equal(await page.locator('#recent-list .recent-row').count(), 5)
    if (process.env.VB_SCREENSHOT_DIR && size.width===390) {
      await page.evaluate(() => window.scrollTo(0,0))
      await page.screenshot({path:process.env.VB_SCREENSHOT_DIR+'/VoiceBridge-Recents.png'})
    }
    await page.getByRole('button',{name:'Call details for Chidi',exact:true}).click()
    await page.locator('#recent-detail').waitFor()
    assert.match(await page.locator('#recent-detail-summary').textContent(),/Missed call/)
    await page.locator('#recent-detail-dial').click()
    assert.equal(await page.locator('#pun').inputValue(),'2000000002')
    assert.equal(await page.locator('#dial-shortcut').getAttribute('aria-expanded'),'true')
    await page.locator('#clear').click()
    await page.locator('[data-digit="2"]').click()
    await page.locator('[data-digit="3"]').click()
    await page.locator('#backspace').click()
    assert.equal(await page.locator('#pun').inputValue(),'2')
    await page.locator('[data-digit="0"]').click()
    assert.equal(await page.locator('#pun').inputValue(),'20')
    assert.equal(await page.locator('#check').isDisabled(),true)
    assert.equal(await page.locator('#translated-call').isDisabled(),true)
    if (size.width < 600) {
      const keypad = await page.locator('#dial-panel').boundingBox()
      const navigation = await page.locator('.tabs').boundingBox()
      const callButton = await page.locator('#check').boundingBox()
      const heading = await page.locator('#recent-heading').boundingBox()
      assert.ok(keypad && navigation && callButton && heading)
      assert.ok(keypad.y + keypad.height <= navigation.y + 2, 'keypad must not overlap bottom navigation')
      assert.ok(callButton.y >= 0 && callButton.y + callButton.height <= navigation.y + 2, 'call control must be visible')
      assert.ok(heading.y >= 0 && heading.y + heading.height <= keypad.y, 'close/filter heading remains above keypad')
      assert.equal(await page.evaluate(() => window.scrollY),0)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true)
    }
    await page.locator('#clear').click()
    if (process.env.VB_SCREENSHOT_DIR && size.width===390) {
      await page.locator('#pun').fill('2000000001')
      await page.evaluate(() => {document.activeElement?.blur(); window.scrollTo(0,0)})
      await page.screenshot({path:process.env.VB_SCREENSHOT_DIR+'/VoiceBridge-Dialpad.png',fullPage:true})
    }
    await page.locator('#pun').fill('2000000010')
    await page.getByRole('button',{name:'Create New Contact',exact:true}).click()
    assert.equal(await page.locator('#contact-pun').inputValue(),'2000000010')
    await page.locator('#contact-label').fill('Kene')
    await page.locator('#contact-last-name').fill('Okafor')
    await page.locator('#contact-save').click()
    await page.locator('#contact-list').getByText('Kene Okafor',{exact:true}).waitFor()
    const entry = page.locator('#contact-list article').filter({hasText:'2000000010'})
    await entry.getByRole('button',{name:'Edit',exact:true}).click()
    assert.equal(await page.locator('#contact-pun').getAttribute('readonly'),'')
    await page.locator('#contact-last-name').fill('Oke')
    await page.locator('#contact-save').click()
    await page.locator('#contact-list').getByText('Kene Oke',{exact:true}).waitFor()
    await page.locator('[data-tab="Recents"]').click()
    await page.locator('#dial-shortcut').click()
    await page.locator('#pun').fill('2000000011')
    await page.getByRole('button',{name:'Add to Existing Contact',exact:true}).click()
    await page.locator('#contact-existing').selectOption('2000000010')
    await page.locator('#contact-save').click()
    await page.locator('#contact-list').getByText('2000000011',{exact:true}).waitFor()
    assert.equal(await page.locator('#contact-list').getByText('Kene Oke',{exact:true}).count(),2)
    await page.locator('[data-tab="Recents"]').click()
    await page.locator('#dial-shortcut').click()
    await page.locator('#pun').fill('2000000012')
    await page.getByRole('button',{name:'Send Message',exact:true}).click()
    await page.locator('#messagePanel').waitFor()
    assert.equal(await page.locator('#chat-name').textContent(),'2000000012')
    await page.locator('[data-tab="Recents"]').click()
    await page.locator('#dial-shortcut').click()
    await page.locator('#dial-shortcut').click()
    assert.equal(await page.locator('#dial-panel').isVisible(),false)
    await page.locator('[data-tab="Contacts"]').click()
    await page.locator('#contacts-panel').waitFor()
    assert.equal(await page.locator('#recent-panel').isVisible(),false)
    await page.locator('[data-tab="Messages"]').click()
    await page.locator('#messagePanel').waitFor()
    await page.locator('[data-tab="Identity"]').click()
    await page.locator('#identity-panel').waitFor()
    assert.equal(await page.locator('#profile-pun').textContent(),'1000000001')
    await page.locator('[data-tab="Recents"]').click()
    await page.locator('#recent-panel').waitFor()
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    assert.deepEqual(errors,[])
    assert.equal(mutations,0)
    await context.close()
    console.log('PASS dialer, missed/search/details, nav, PUN, media lock, no overflow or external traffic:',size)
  }
} finally {
  await browser.close()
  server.closeAllConnections()
  await new Promise(resolve=>server.close(resolve))
}
