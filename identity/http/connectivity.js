import { AuthError, publicAuthConfig, readBearer, verifiedUser } from '../auth.mjs'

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
        reason: 'NO_VERIFIED_CONNECTIVITY_EVIDENCE',
      })
    } catch (error) {
      if (error instanceof AuthError) return send(error.status, { error: error.message })
      return send(503, { error: 'Connectivity check unavailable.' })
    }
  }
}

export default createConnectivityHandler()
