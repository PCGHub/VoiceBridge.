import { createHmac } from 'node:crypto'
import { AuthError, publicAuthConfig, readBearer, verifiedUser } from '../auth.mjs'

const orderPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function readSimulationOrder({ issuer, subject, order, fetcher }) {
  const { VERCEL_ENV, NETBRIDGE_SIMULATION_READ_KEY: key, NETBRIDGE_DEV_PUBLISHABLE_KEY: apiKey } = process.env
  if (VERCEL_ENV !== 'preview' || !/^[0-9a-f]{64}$/.test(key ?? '') || !apiKey?.startsWith('sb_publishable_')) {
    return { status: 503, body: { error: 'Simulation record lookup is unavailable.' } }
  }
  const expires = Math.floor(Date.now() / 1000) + 20
  const signature = createHmac('sha256', Buffer.from(key, 'hex'))
    .update(['netbridge-simulation-read-v1', issuer, subject, order, expires].join('\n')).digest('hex')
  const response = await fetcher('https://gtszgdefljhplzeikewa.supabase.co/rest/v1/rpc/netbridge_verify_voicebridge_simulation_read', {
    method: 'POST',
    headers: { apikey: apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ verified_issuer: issuer, verified_subject: subject, requested_order: order, expires_at: expires, signature }),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error('Simulation lookup failed')
  const rows = await response.json()
  if (Array.isArray(rows) && !rows.length) return { status: 404, body: { error: 'Simulation record unavailable.' } }
  const [record] = Array.isArray(rows) ? rows : []
  if (rows?.length !== 1 || record?.id !== order || typeof record.product_id !== 'string' ||
      typeof record.state !== 'string' || typeof record.created_at !== 'string') throw new Error('Invalid simulation result')
  return { status: 200, body: { simulation: true, record: {
    id: record.id, productId: record.product_id, state: record.state, createdAt: record.created_at,
  } } }
}

// Preflight for the embedded NetBridge engine. No balances or recipient claims
// come from the browser, and there is no path to reserve or purchase data.
export function createConnectivityHandler({ fetcher = fetch } = {}) {
  return async function connectivity(request, response) {
    response.setHeader('Cache-Control', 'private, no-store')
    response.setHeader('Content-Type', 'application/json')
    const send = (status, body) => {
      response.statusCode = status
      response.end(JSON.stringify(body))
    }
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET')
      return send(405, { error: 'Use GET.' })
    }
    try {
      const token = readBearer(request)
      if (!token) throw new AuthError()
      const { url, key: apiKey } = publicAuthConfig()
      const user = await verifiedUser(token, { url, apiKey, fetcher })
      const order = new URL(request.url ?? '/', 'http://localhost').searchParams.get('order')
      if (order !== null) {
        if (!orderPattern.test(order)) return send(400, { error: 'Enter a valid simulation record ID.' })
        const issuer = process.env.SUPABASE_AUTH_ISSUER || new URL('/auth/v1', url).href
        const { status, body } = await readSimulationOrder({ issuer, subject: user.id, order: order.toLowerCase(), fetcher })
        return send(status, body)
      }
      const ownIdentity = new URL('/rest/v1/v3_identities', url)
      ownIdentity.searchParams.set('select', 'pun')
      ownIdentity.searchParams.set('user_id', 'eq.' + user.id)
      const result = await fetcher(ownIdentity, {
        headers: { apikey: apiKey, Authorization: 'Bearer ' + token },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      })
      if (!result.ok) throw new Error('Identity read failed')
      const rows = await result.json()
      if (Array.isArray(rows) && rows.length === 0) return send(409, { error: 'Set up your permanent PUN first.' })
      if (!Array.isArray(rows) || rows.length !== 1 || !/^[1-9][0-9]{9}$/.test(rows[0]?.pun ?? '')) {
        throw new Error('Invalid identity response')
      }
      return send(200, {
        pun: rows[0].pun,
        simulation: true,
        eligible: false,
        dataBalance: 'unknown',
        reason: 'NO_VERIFIED_CONNECTIVITY_EVIDENCE',
      })
    } catch (error) {
      if (error instanceof AuthError) return send(error.status, { error: error.message })
      return send(503, { error: 'Connectivity check unavailable.' })
    }
  }
}

export default createConnectivityHandler()
