import { voiceAcceptanceActor, voiceAcceptanceCall, voiceAcceptanceWindow } from '../voice-acceptance.mjs'
import { recordSecurityEvent } from '../security-events.mjs'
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
    const timing = {}
    let started = performance.now()
    const user = await verifiedUser(readBearer(req))
    timing.auth = Math.round(performance.now() - started)
    if (!directMediaEnabled()) return send(503, { error: 'Hosted media admission has not been verified or the test has ended' })
    if (!voiceAcceptanceActor(user.id)) return send(403, { error: 'Account is outside the isolated voice test' })
    let input
    try { input = await readRequest(req) } catch { return send(400, { error: 'Invalid request' }) }
    if (typeof input.id !== 'string' || !callIdPattern.test(input.id)) return send(400, { error: 'Invalid call' })

    started = performance.now()
    const state = await runDirectCall(user.id, 'media', { id: input.id })
    timing.admission = Math.round(performance.now() - started)
    if (state.code !== 'ok') {
      if (!(await cleanDirectRooms(state.cleanup))) recordSecurityEvent('media.cleanup_pending')
      recordSecurityEvent('media.access_denied')
      return send(403, { error: 'Call not accepted' })
    }
    if (!voiceAcceptanceCall(state.call)) return send(403, { error: 'Call is outside the isolated voice test' })
    const { url, apiKey, secret, client } = directProvider()
    const name = directRoomName(input.id)
    started = performance.now()
    const room = await client.createRoom({ name, maxParticipants: 2, emptyTimeout: 120, departureTimeout: 120 })
    timing.room = Math.round(performance.now() - started)
    if (room.maxParticipants !== 2) return send(503, { error: 'Media capacity cannot be guaranteed' })

    // Sign before the final authoritative state check. A concurrent termination
    // can then revoke this credential even if the HTTP response arrives late.
    started = performance.now()
    const access = new AccessToken(apiKey, secret, { identity: user.id, ttl: '45s' })
    access.addGrant({
      roomJoin: true, room: name, canPublish: true, canSubscribe: true,
      canPublishData: state.call.mode === 'multilingual' && directMultilingualEnabled(),
      canPublishSources: [TrackSource.MICROPHONE],
    })
    const token = await access.toJwt()
    timing.sign = Math.round(performance.now() - started)
    started = performance.now()
    const confirm = await runDirectCall(user.id, 'media', { id: input.id })
    timing.confirm = Math.round(performance.now() - started)
    if (confirm.code !== 'ok' || !voiceAcceptanceCall(confirm.call)) {
      if (confirm.code === 'ok') await runDirectCall(user.id, 'end', { id: input.id })
      if (!(await cleanDirectRooms([input.id], { provider: client }))) recordSecurityEvent('media.cleanup_pending')
      recordSecurityEvent('media.access_denied')
      return send(403, { error: 'Call ended' })
    }
    const trial = voiceAcceptanceWindow()
    return send(200, { url, token, timing, ...(trial && { testRemainingMs: Math.max(0, trial.deadline - Date.now()) }) })
  } catch (error) {
    if (error instanceof AuthError) return send(error.status, { error: error.message })
    recordSecurityEvent('media.unavailable')
    return send(503, { error: 'Media unavailable' })
  }
}
