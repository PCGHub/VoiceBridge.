import { ECDH } from 'node:crypto'
import { waitUntil } from '@vercel/functions'
import { sendNotification } from 'web-push'
import { createPrivateRpc, uuidPattern } from './private-rpc.mjs'

export const pushPreferenceKeys = ['call', 'message', 'missed', 'preview', 'sound', 'vibrate']
export const pushEnabled = () => process.env.ENABLE_V3_PUSH === '1'
  && (process.env.VERCEL !== '1' || process.env.VERCEL_ENV === 'preview')
  && Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY && process.env.VAPID_SUBJECT)

export function pushEndpoint(value) {
  if (typeof value !== 'string' || value.length > 2048) return null
  try {
    const url = new URL(value)
    const host = url.hostname
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || url.pathname === '/') return null
    if (host !== 'fcm.googleapis.com' && host !== 'updates.push.services.mozilla.com'
      && !host.endsWith('.push.apple.com') && !host.endsWith('.notify.windows.com')) return null
    return url.href
  } catch {
    return null
  }
}

function key(value, size) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) return null
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === size && bytes.toString('base64url') === value ? bytes : null
}

export function pushRegistration(input) {
  const endpoint = pushEndpoint(input?.endpoint)
  const p256dh = key(input?.keys?.p256dh, 65)
  if (!endpoint || !p256dh || p256dh[0] !== 4 || !key(input?.keys?.auth, 16)
    || !pushPreferenceKeys.every(name => typeof input?.preferences?.[name] === 'boolean')) return null
  try { ECDH.convertKey(p256dh, 'prime256v1') } catch { return null }
  const expires = input.expirationTime
  if (expires != null && (!Number.isSafeInteger(expires) || expires <= Date.now() || expires > 8.64e15)) return null
  return {
    endpoint, p256dh: input.keys.p256dh, auth: input.keys.auth,
    expiresAt: expires == null ? null : new Date(expires).toISOString(),
    preferences: Object.fromEntries(pushPreferenceKeys.map(name => [name, input.preferences[name]])),
  }
}

const rpc = (...args) => createPrivateRpc({
  url: process.env.SUPABASE_URL, serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY,
})(...args)

export async function dispatchPush(objectId = null, {
  run = rpc, send = sendNotification, enabled = pushEnabled(),
} = {}) {
  if (!enabled || (objectId !== null && !uuidPattern.test(objectId))) return
  const jobs = await run('v3_push_claim', { p_object: objectId })
  await Promise.all(jobs.map(async job => {
    let result = 'done'
    const endpoint = pushEndpoint(job.endpoint)
    const remaining = Math.floor((Date.parse(job.expiresAt) - Date.now()) / 1000)
    let retryDelay = 2 ** job.attempts
    if (job.deliver && remaining > 0 && endpoint) {
      try {
        await send({ endpoint, keys: { p256dh: job.p256dh, auth: job.auth } }, JSON.stringify({
          kind: job.kind, id: job.objectId, owner: job.owner, pun: job.pun,
          preview: job.preview, expiresAt: job.expiresAt, sound: job.sound, vibrate: job.vibrate,
        }), {
          TTL: Math.min(remaining, 900), urgency: job.kind === 'call' ? 'high' : 'normal',
          topic: (job.kind[0] + job.objectId.replaceAll('-', '')).slice(0, 32), timeout: 4500,
          vapidDetails: { subject: process.env.VAPID_SUBJECT, publicKey: process.env.VAPID_PUBLIC_KEY,
            privateKey: process.env.VAPID_PRIVATE_KEY },
        })
      } catch (error) {
        const status = error.statusCode
        if (status === 404 || status === 410) result = 'invalid'
        else if (status === 429 || !status || status >= 500) {
          result = 'retry'
          const header = error.headers?.['retry-after']
          const seconds = Number(header)
          if (Number.isFinite(seconds)) retryDelay = Math.max(retryDelay, seconds)
          else if (Number.isFinite(Date.parse(header))) retryDelay = Math.max(retryDelay, Math.ceil((Date.parse(header) - Date.now()) / 1000))
        }
        else result = 'done'
      }
    } else if (!endpoint) result = 'invalid'
    await run('v3_push_finish', { p_id: job.id, p_lease: job.lease, p_result: result, p_delay: Math.min(300, retryDelay) })
  }))
}

export function queuePush(objectId) {
  if (!pushEnabled() || !uuidPattern.test(objectId)) return
  waitUntil(dispatchPush(objectId).catch(() => console.warn('VoiceBridge push dispatch deferred')))
}

export async function maintainPush() {
  if (!pushEnabled()) return
  await dispatchPush()
  await rpc('v3_push_prune')
}
