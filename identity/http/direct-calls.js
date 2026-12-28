import { voiceAcceptanceActor, voiceAcceptanceWindow } from '../voice-acceptance.mjs'
import { recordSecurityEvent } from '../security-events.mjs'
import { queuePush } from '../push.mjs'
import { AuthError, readBearer, verifiedUser } from '../auth.mjs'
import { readRequest } from '../read-request.mjs'
import { normalizePun } from '../pun.mjs'
import { callIdPattern, cleanDirectRooms, directMediaEnabled, directMultilingualEnabled, runDirectCall } from '../direct-call-service.mjs'

const actions = new Set(['accept', 'decline', 'cancel', 'end', 'heartbeat', 'ring_ack'])
const errors = {
  forbidden: [403, 'Verified PUN required'],
  unavailable: [404, 'Call or recipient unavailable'],
  busy: [409, 'One participant is already in a call'],
  closed: [409, 'Call state changed or the call ended'],
  rate: [429, 'Wait before placing another call'],
  invalid: [400, 'Invalid call request'],
}

export function createDirectCallsHandler({
  verify = verifiedUser, run = runDirectCall, clean = cleanDirectRooms,
  mediaEnabled = directMediaEnabled, multilingualEnabled = directMultilingualEnabled,
  notify = queuePush,
} = {}) {
  return async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'application/json')
    const send = (status, data) => { res.statusCode = status; res.end(JSON.stringify(data)) }
    if (!['GET', 'POST'].includes(req.method)) return send(405, { error: 'Use GET or POST' })

    try {
      const user = await verify(readBearer(req))
      let op = 'list'
      let args = {}
      if (req.method === 'POST') {
        let data
        try { data = await readRequest(req) } catch { return send(400, { error: 'Invalid request' }) }
        op = data.action
        if (op === 'dial') {
          if (!mediaEnabled()) return send(503, { error: 'Direct calls are disabled until hosted media admission is verified' })
          const mode = data.mode ?? 'normal'
          const pun = normalizePun(data.pun)
          if (!pun || !['normal', 'multilingual'].includes(mode)) return send(400, { error: 'Invalid PUN or call mode' })
          if (mode === 'multilingual' && !multilingualEnabled()) {
            return send(503, { error: 'Direct translation is unavailable. Use the multilingual workspace.' })
          }
          args = { pun, mode }
        } else {
          if (!actions.has(op) || typeof data.id !== 'string' || !callIdPattern.test(data.id)) {
            return send(400, { error: 'Invalid call action' })
          }
          args = { id: data.id }
        }
      }
      // Outside the scoped trial, deny new calls and terminate a lingering heartbeat.
      if (!voiceAcceptanceActor(user.id) && ['dial', 'accept', 'heartbeat'].includes(op)) {
        const trial = voiceAcceptanceWindow()
        if (op === 'heartbeat' && trial?.users.includes(user.id)) {
          const ended = await run(user.id, 'end', args)
          await clean(ended.cleanup)
        }
        return send(403, { error: 'Isolated voice test is not open for this account' })
      }
      const result = await run(user.id, op, args)
      const cleaned = await clean(result.cleanup)
      if (!cleaned) recordSecurityEvent('media.cleanup_pending')
      if (result.code !== 'ok') {
        if (result.code === 'rate') recordSecurityEvent('call.rate_limited')
        const [status, error] = errors[result.code] ?? [503, 'Call service unavailable']
        return send(status, { error })
      }
      if (op === 'accept' && result.call?.state !== 'accepted') return send(409, { error: 'This incoming call is no longer available' })
      if (op === 'end') recordSecurityEvent('call.ended')
      if (op === 'dial') notify(result.call?.id)
      if (op === 'list') return send(200, { calls: result.calls })
      return send(op === 'dial' ? 201 : 200, { call: result.call, ...(!cleaned && { mediaCleanupPending: true }) })
    } catch (error) {
      if (error instanceof AuthError) return send(error.status, { error: error.message })
      recordSecurityEvent('call.storage_unavailable')
      return send(503, { error: 'Call service unavailable' })
    }
  }
}

export default createDirectCallsHandler()
