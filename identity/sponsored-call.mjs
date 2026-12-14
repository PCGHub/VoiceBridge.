import { supabaseOrigin } from './auth.mjs'
import { callIdPattern } from './direct-call-service.mjs'

const closeStates = { accept: 'accepted', decline: 'declined', cancel: 'cancelled', end: 'ended' }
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
      connectionTimeoutMillis: 750,
      statement_timeout: 750,
      query_timeout: 1500,
      idleTimeoutMillis: 5000,
      allowExitOnIdle: true,
    })
    pool.on('error', () => console.warn('NetBridge simulation connection interrupted'))
  }
  return pool.query(sql, values)
}

export async function syncSponsoredCall(actor, operation, call, {
  env = process.env,
  query = queryAdapter,
} = {}) {
  if (env.VERCEL_ENV !== 'preview' || env.ENABLE_NETBRIDGE_CALL_SIMULATION !== '1') return
  if (call?.mode !== 'normal' || ![call.id, call.caller_id, call.recipient_id].every(
    value => typeof value === 'string' && callIdPattern.test(value),
  ) || call.caller_id === call.recipient_id || ![call.caller_id, call.recipient_id].includes(actor)) return

  const inviting = operation === 'dial' && actor === call.caller_id && call.state === 'ringing'
  const closing = Object.hasOwn(closeStates, operation) && closeStates[operation] === call.state
  if (!inviting && !closing) return
  if (operation === 'cancel' && actor !== call.caller_id) return
  if (['accept', 'decline'].includes(operation) && actor !== call.recipient_id) return

  try {
    const database = new URL(env.NETBRIDGE_CALL_SIMULATION_DATABASE_URL)
    if (!['postgres:', 'postgresql:'].includes(database.protocol) ||
      database.username !== 'netbridge_voicebridge_preview' || !database.password ||
      !database.hostname || database.pathname.length < 2) return
    const issuer = env.SUPABASE_AUTH_ISSUER || new URL('/auth/v1', supabaseOrigin(env.SUPABASE_URL)).href
    await query(
      'select public.netbridge_apply_voicebridge_simulated_call($1,$2,$3,$4,$5)',
      [issuer, call.caller_id, call.recipient_id, call.id, inviting ? 'invite' : 'cancel'],
      database.href,
    )
  } catch {
    // The VoiceBridge state and response remain authoritative during a simulator outage.
    console.warn('NetBridge call simulation unavailable')
  }
}
