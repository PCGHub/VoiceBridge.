import { AccessToken, TrackSource } from 'livekit-server-sdk'
import { AuthError, readBearer, verifiedUser } from '../auth.mjs'
import { readRequest } from '../read-request.mjs'
import { callIdPattern, cleanDirectRooms, directMediaEnabled, directMultilingualEnabled, directProvider, directRoomName, runDirectCall } from '../direct-call-service.mjs'

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Type', 'application/json')
  const send = (status, data) => { res.statusCode = status; res.end(JSON.stringify(data)) }
  if (req.method !== 'POST') return send(405, { error: 'Use POST' })

  try {
    const user = await verifiedUser(readBearer(req))
    if (!directMediaEnabled()) return send(503, { error: 'Hosted media admission has not been verified' })
    let input
    try { input = await readRequest(req) } catch { return send(400, { error: 'Invalid request' }) }
    if (typeof input.id !== 'string' || !callIdPattern.test(input.id)) return send(400, { error: 'Invalid call' })

    const state = await runDirectCall(user.id, 'media', { id: input.id })
    if (state.code !== 'ok') {
      await cleanDirectRooms(state.cleanup)
      return send(403, { error: 'Call not accepted' })
    }
    const { url, apiKey, secret, client } = directProvider()
    const name = directRoomName(input.id)
    const room = await client.createRoom({ name, maxParticipants: 2, emptyTimeout: 120, departureTimeout: 120 })
    const confirm = await runDirectCall(user.id, 'media', { id: input.id })
    if (confirm.code !== 'ok') {
      // If a server-side end raced with provisioning, remove the late room.
      await cleanDirectRooms([input.id], { provider: client })
      return send(403, { error: 'Call ended' })
    }
    if (room.maxParticipants !== 2) return send(503, { error: 'Media capacity cannot be guaranteed' })

    const access = new AccessToken(apiKey, secret, { identity: user.id, ttl: '45s' })
    access.addGrant({
      roomJoin: true, room: name, canPublish: true, canSubscribe: true,
      canPublishData: confirm.call.mode === 'multilingual' && directMultilingualEnabled(),
      canPublishSources: [TrackSource.MICROPHONE],
    })
    return send(200, { url, token: await access.toJwt() })
  } catch (error) {
    if (error instanceof AuthError) return send(error.status, { error: error.message })
    return send(503, { error: 'Media unavailable' })
  }
}
