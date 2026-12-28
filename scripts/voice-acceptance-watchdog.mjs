// Run only during a supervised acceptance window, with credentials for the isolated project.
// No customer projects, recording, agents, or translations are touched by this script.
import { RoomServiceClient } from 'livekit-server-sdk'
import { voiceAcceptanceWindow } from '../identity/voice-acceptance.mjs'
import { setTimeout as sleep } from 'node:timers/promises'

const window = voiceAcceptanceWindow(process.env)
if (!window || !window.deadline || !window.users.length || !process.env.LIVEKIT_API_KEY || !process.env.LIVEKIT_API_SECRET) {
  throw new Error('Invalid isolated voice acceptance scope')
}
const end = window.deadline
const client = new RoomServiceClient(process.env.LIVEKIT_URL.replace(/^ws/, 'http'), process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET, { requestTimeout: 5 })
const roomPattern = /^v3-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
let stop = false
process.on('SIGINT', () => { stop=true }); process.on('SIGTERM', () => { stop=true })
async function remove(rooms) {
  for (const room of rooms) {
    if (!roomPattern.test(room.name)) throw new Error('Unexpected room in isolated project')
    const cutoff = BigInt(Math.floor(Date.now()/1000)+1)
    for (const id of window.users) {
      try { await client.removeParticipant(room.name,id,{revokeTokenTs:cutoff}) } catch (error) {
        if (error.code !== 'not_found' && error.status !== 404) throw error
      }
    }
    try { await client.deleteRoom(room.name) } catch (error) {
      if (error.code !== 'not_found' && error.status !== 404) throw error
    }
  }
}
let expired = false
let consecutiveErrors=0
while (true) {
  try {
    const rooms = await client.listRooms()
    if (rooms.some(r=>!roomPattern.test(r.name))) throw new Error('Unrecognized isolated project room')
    const participants = rooms.reduce((n,r)=>n+r.numParticipants,0)
    expired ||= stop || Date.now() >= end || participants > 2 || rooms.some(r=>r.maxParticipants!==2)
    if (expired) await remove(rooms)
    consecutiveErrors=0
    console.log(JSON.stringify({ time:new Date().toISOString(), rooms:rooms.length, participants, cleanup:expired }))
    if (expired && !rooms.length && Date.now() > end+90_000) break
  } catch {
    consecutiveErrors++
    expired = true
    console.error('Isolated media watchdog needs retry',consecutiveErrors)
  }
  await sleep(10_000)
}
