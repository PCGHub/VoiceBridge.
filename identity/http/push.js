import { AuthError, readBearer, verifiedUser } from '../auth.mjs'
import { createPrivateRpc, preparePrivateResponse } from '../private-rpc.mjs'
import { pushEnabled, pushEndpoint, pushRegistration } from '../push.mjs'
import { readRequest } from '../read-request.mjs'

export default async function push(request, response) {
  const send = preparePrivateResponse(response)
  if (!['GET', 'POST'].includes(request.method)) return send(405, { error: 'Use GET or POST.' })
  try {
    const user = await verifiedUser(readBearer(request))
    if (request.method === 'GET') {
      return send(200, { publicKey: pushEnabled() ? process.env.VAPID_PUBLIC_KEY : null })
    }
    if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
      return send(415, { error: 'Use application/json.' })
    }
    let body
    try { body = await readRequest(request) } catch { return send(400, { error: 'Invalid notification request.' }) }
    const action = body?.action
    const endpoint = pushEndpoint(body?.endpoint)
    const data = action === 'register' ? pushRegistration(body) : action === 'remove' && endpoint ? { endpoint } : null
    if (!data) return send(400, { error: 'Invalid notification subscription.' })
    if (action === 'register' && !pushEnabled()) return send(503, { error: 'Background notifications are unavailable.' })
    const rpc = createPrivateRpc({ url: process.env.SUPABASE_URL, serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY })
    const result = await rpc('v3_push_device', { p_owner: user.id, p_action: action, p_data: data })
    if (result.status === 'ok') return send(200, { registered: action === 'register' })
    if (result.status === 'conflict') return send(409, { error: 'This subscription belongs to another account.' })
    if (result.status === 'limited') return send(429, { error: 'Device limit reached or settings changed too recently.' })
    return send(503, { error: 'Notification storage unavailable.' })
  } catch (error) {
    if (error instanceof AuthError) return send(error.status, { error: error.message })
    return send(503, { error: 'Notification service unavailable.' })
  }
}
