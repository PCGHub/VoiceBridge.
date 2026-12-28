// A deliberately narrow, temporary guard for the December isolated VoiceBridge trial.
// The exact RTC project cannot issue any call credentials without a short test window.
const rtcHost = 'voicebridge-isolated-voice-acce-ylbna5hv.livekit.cloud'
const dbOrigin = 'https://mlzptpxjgulsewqnozkv.supabase.co'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const maxWindow = 20 * 60_000

export function isVoiceAcceptance(env = process.env) {
  try { return new URL(env.LIVEKIT_URL).hostname === rtcHost || env.VOICE_ACCEPTANCE_ONLY === '1' }
  catch { return env.VOICE_ACCEPTANCE_ONLY === '1' }
}

export function voiceAcceptanceWindow(env = process.env, now = Date.now()) {
  if (!isVoiceAcceptance(env)) return null
  const invalid = { active: false, users: [], deadline: null }
  try {
    const url = new URL(env.LIVEKIT_URL)
    const users = (env.VOICE_ACCEPTANCE_USERS || '').split(',').map(x => x.trim())
    const start = Date.parse(env.VOICE_ACCEPTANCE_START)
    const end = Date.parse(env.VOICE_ACCEPTANCE_END)
    if (env.VERCEL_ENV !== 'preview' || env.VOICE_ACCEPTANCE_ONLY !== '1'
      || url.origin !== 'wss://' + rtcHost || url.pathname !== '/' || url.username || url.password || url.search || url.hash
      || new URL(env.SUPABASE_URL).origin !== dbOrigin
      || env.ENABLE_V3_MULTILINGUAL === '1' || env.ENABLE_NETBRIDGE_CALL_SIMULATION === '1'
      || users.length !== 2 || new Set(users).size !== 2 || !users.every(x => uuid.test(x))
      || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || end-start > maxWindow) return invalid
    return { active: now >= start && now < end, users, deadline: end }
  } catch { return invalid }
}

export function voiceAcceptanceActor(user, env = process.env, now = Date.now()) {
  const window = voiceAcceptanceWindow(env, now)
  return window === null || (window.active && window.users.includes(user))
}

export function voiceAcceptanceCall(call, env = process.env, now = Date.now()) {
  const window = voiceAcceptanceWindow(env, now)
  if (window === null) return true
  return window.active && call?.mode === 'normal' && call.caller_id !== call.recipient_id
    && window.users.includes(call.caller_id) && window.users.includes(call.recipient_id)
}
