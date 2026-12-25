import { supabaseOrigin, supabaseServiceHeaders } from './auth.mjs'
import { callIdPattern } from './direct-call-service.mjs'

let pool

async function queryAdapter(sql, values, connectionString) {
  if (!pool) {
    const { Pool } = await import('pg')
    const url = new URL(connectionString)
    // Enforce certificate verification using the runtime's trust store.
    for (const key of [...url.searchParams.keys()]) url.searchParams.delete(key)
    pool ??= new Pool({
      connectionString: url.href,
      ssl: { rejectUnauthorized: true },
      max: 2,
      // Free Neon compute can wake from idle. This runs only in maintenance,
      // not in the ordinary call request; timeouts remain bounded.
      connectionTimeoutMillis: 4000,
      statement_timeout: 2000,
      query_timeout: 4000,
      idleTimeoutMillis: 5000,
      allowExitOnIdle: true,
    })
    pool.on('error', () => console.warn('NetBridge simulation connection interrupted'))
  }
  return pool.query(sql, values)
}

async function outboxRpc(base, key, method, args = {}) {
  const response = await fetch(new URL('/rest/v1/rpc/' + method, base), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1500),
    headers: { ...supabaseServiceHeaders(key), 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('NetBridge outbox RPC unavailable')
  }
  return method === 'v3_claim_sponsorship' ? response.json() : response.body?.cancel()
}

export async function reconcileSponsoredCalls({
  env = process.env,
  query = queryAdapter,
  rpc = outboxRpc,
} = {}) {
  if (env.VERCEL_ENV !== 'preview' || env.ENABLE_NETBRIDGE_CALL_SIMULATION !== '1') return 0
  try {
    const database = new URL(env.NETBRIDGE_CALL_SIMULATION_DATABASE_URL)
    if (!['postgres:', 'postgresql:'].includes(database.protocol) ||
      !['netbridge_voicebridge_preview', 'netbridge_voicebridge_acceptance_runtime'].includes(database.username) || !database.password ||
      !database.hostname || !/^\/phase6_[a-z0-9_]+$/.test(database.pathname)) return 0
    const base = supabaseOrigin(env.SUPABASE_URL)
    // Never claim an outbox using inherited/shared Preview identity settings.
    const acceptanceBase = supabaseOrigin(env.NETBRIDGE_CALL_SIMULATION_ACCEPTANCE_SUPABASE_URL)
    if (base.origin !== acceptanceBase.origin) return 0
    const issuer = env.SUPABASE_AUTH_ISSUER || new URL('/auth/v1', base).href
    const call = (method, args) => rpc(base, env.SUPABASE_SERVICE_ROLE_KEY, method, args)
    const entries = await call('v3_claim_sponsorship')
    if (!Array.isArray(entries) || entries.length > 8) throw new Error('Invalid outbox batch')

    let delivered = 0
    for (const entry of entries) {
      try {
        const { call_id, caller_id, recipient_id, operation, revision: rawRevision } = entry
        const revision = typeof rawRevision === 'string' && /^[1-9]\d{0,15}$/.test(rawRevision)
          ? Number(rawRevision) : rawRevision
        if (![call_id, caller_id, recipient_id].every(value => typeof value === 'string' && callIdPattern.test(value)) ||
          !['invite', 'cancel'].includes(operation) || !Number.isSafeInteger(revision) || revision < 1) continue
        const result = await query(
          'select public.netbridge_apply_voicebridge_simulated_call($1,$2,$3,$4,$5) as outcome',
          [issuer, caller_id, recipient_id, call_id, operation], database.href,
        )
        const outcome = result.rows?.[0]?.outcome
        // Policy rejection is final for this immutable call event. Other
        // outcomes and any transport error leave the event available for retry.
        if (!['OK', 'CLOSED', 'DENIED', 'PAUSED', 'RATE_LIMIT', 'ALREADY_RINGING', 'IDEMPOTENCY_CONFLICT'].includes(outcome)) continue
        await call('v3_ack_sponsorship', { event_call: call_id, event_revision: revision })
        delivered++
      } catch {
        console.warn('NetBridge sponsorship event will retry')
      }
    }
    return delivered
  } catch {
    console.warn('NetBridge sponsorship reconciliation unavailable')
    return 0
  }
}
