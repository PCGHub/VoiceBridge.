import { RoomServiceClient } from 'livekit-server-sdk'
import { supabaseOrigin, supabaseServiceHeaders } from './auth.mjs'
import { voiceAcceptanceWindow, isVoiceAcceptance } from './voice-acceptance.mjs'

export const callIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const directRoomName = id => `v3-${id}`
export const directMediaEnabled = () => Boolean(
  process.env.LIVEKIT_URL && process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET
  && (process.env.VERCEL !== '1' || process.env.LIVEKIT_STRICT_ADMISSION === '1')
  && (voiceAcceptanceWindow()?.active ?? true),
)
export const directMultilingualEnabled = () => !isVoiceAcceptance() && process.env.ENABLE_V3_MULTILINGUAL === '1'
  && Boolean(process.env.AZURE_SPEECH_KEY && process.env.AZURE_SPEECH_REGION)

export async function runDirectCall(actor, op, args = {}, {
  base = supabaseOrigin(process.env.SUPABASE_URL),
  key = process.env.SUPABASE_SERVICE_ROLE_KEY,
  fetcher = fetch,
} = {}) {
  const response = await fetcher(new URL('/rest/v1/rpc/voicebridge_v3_call', base), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
    headers: { ...supabaseServiceHeaders(key), 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor, op, args }),
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error('Direct call storage unavailable')
  }
  return response.json()
}

function directMediaOrigin(url) {
  const endpoint = new URL(url)
  const local = ['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname) && process.env.VERCEL !== '1'
  if (endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash
    || (!['wss:', 'https:'].includes(endpoint.protocol) && !(local && ['ws:', 'http:'].includes(endpoint.protocol)))) {
    throw new Error('Invalid LiveKit endpoint')
  }
  return endpoint.origin.replace(/^http/, 'ws')
}

// This is only an origin, never a room name, token, key or authorization.
export function publicDirectMediaEndpoint() {
  if (!directMediaEnabled()) return null
  try { return directMediaOrigin(process.env.LIVEKIT_URL) } catch { return null }
}

export function directProvider() {
  const { LIVEKIT_URL: url, LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: secret } = process.env
  if (!url || !apiKey || !secret) throw new Error('Direct media unavailable')
  const ws = directMediaOrigin(url)
  return { url: ws, apiKey, secret, client: new RoomServiceClient(ws.replace(/^ws/, 'http'), apiKey, secret, { requestTimeout: 5 }) }
}

export async function cleanDirectRooms(ids = [], { provider, run = runDirectCall } = {}) {
  if (!Array.isArray(ids) || ids.length === 0) return true
  try {
    const client = provider ?? directProvider().client
    const outcomes = await Promise.allSettled(ids.slice(0, 8).map(async id => {
      if (typeof id !== 'string' || !callIdPattern.test(id)) throw new Error('Invalid call ID')
      // Hosted admission must revoke participant credentials before room deletion.
      // Read both identities from the authoritative call record, not just connected peers.
      if (process.env.LIVEKIT_STRICT_ADMISSION === '1') {
        const base = supabaseOrigin(process.env.SUPABASE_URL)
        const lookup = new URL('/rest/v1/v3_calls', base)
        lookup.searchParams.set('id', 'eq.' + id)
        lookup.searchParams.set('select', 'caller_id,recipient_id,state')
        const response = await fetch(lookup, {
          headers: supabaseServiceHeaders(process.env.SUPABASE_SERVICE_ROLE_KEY),
          redirect: 'error', signal: AbortSignal.timeout(5000),
        })
        if (!response.ok) throw new Error('Cleanup identities unavailable')
        const rows = await response.json()
        if (rows.length !== 1 || rows[0].state !== 'ended') throw new Error('Call not ended')
        const { caller_id, recipient_id } = rows[0]
        if (!callIdPattern.test(caller_id) || !callIdPattern.test(recipient_id)) throw new Error('Invalid cleanup identities')
        const cutoff = BigInt(Math.floor(Date.now() / 1000) + 1)
        for (const identity of [caller_id, recipient_id]) {
          await client.removeParticipant(directRoomName(id), identity, { revokeTokenTs: cutoff })
        }
      }
      try {
        await client.deleteRoom(directRoomName(id))
      } catch (error) {
        if (error.code !== 'not_found' && error.status !== 404) throw error
      }
      const result = await run(null, 'media_closed', { id })
      if (result.code !== 'ok') throw new Error('Cleanup record unavailable')
    }))
    return outcomes.every(outcome => outcome.status === 'fulfilled')
  } catch {
    return false
  }
}

export async function sweepDirectCalls() {
  const result = await runDirectCall(null, 'sweep')
  if (result.code !== 'ok' || !await cleanDirectRooms(result.cleanup)) throw new Error('Direct call cleanup pending')
}
