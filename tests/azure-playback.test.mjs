import assert from 'node:assert/strict'
import { test } from 'node:test'
import { AzureClient } from '../public/azure-client.js'

test('late translated audio is ignored when the recipient changes listening language', () => {
  let language = 'es'
  const played = []
  const client = new AzureClient({ currentTime: 0 }, {}, { onEvent() {}, onState() {} }, {
    member: {}, acceptsLanguage: code => code === language,
  })
  client.play = bytes => played.push(new Uint8Array(bytes)[0])
  const packet = (to, byte) => new TextEncoder().encode(JSON.stringify({
    type: 'audio', id: '00000000-0000-0000-0000-000000000001', to, pcm: Buffer.from([byte, 0]).toString('base64'),
  }))
  const receive = (to, byte) => client.receivePeer(packet(to, byte), 'partner', 'voicebridge-azure-v1')
  receive('en', 1)
  receive('es', 2)
  language = 'en'
  receive('es', 3)
  receive('en', 4)
  assert.deepEqual(played, [2, 4])
})
