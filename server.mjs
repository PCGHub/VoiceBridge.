import { isVoiceAcceptance } from './identity/voice-acceptance.mjs'
import { recordSecurityEvent } from './identity/security-events.mjs'
import { reconcileSponsoredCalls } from './identity/sponsored-call.mjs'
import messagesHandler from './identity/http/messages.js'
import verificationHandler from './identity/http/verification.js'
import { AuthError, readBearer, verifiedUser } from './identity/auth.mjs'
import { directMultilingualEnabled, runDirectCall, sweepDirectCalls } from './identity/direct-call-service.mjs'
import { createMultilingualCallCheck, MultilingualAccessError } from './identity/multilingual-session.mjs'
import push from './identity/http/push.js'
import { maintainPush } from './identity/push.mjs'
import connectivity from './identity/http/connectivity.js'
import directCalls from './identity/http/direct-calls.js'
import directMedia from './identity/http/direct-media.js'
import identityHandler from './identity/http/identity.js'
import identityConfig from './identity/http/identity-config.js'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { azureVoices, createAzureSpeech, maxPcm } from './azure-speech.mjs'
import { createSpeechBudget, reserveSpeech } from './speech-budget.mjs'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'
import { isIP } from 'node:net'
import { AccessToken, RoomServiceClient, TrackSource } from 'livekit-server-sdk'
import { capability, createRoomStore, hashSecret, heartbeatSeconds, makeMembership, makeRoom, tokenSeconds, uuid } from './rooms.mjs'

const unzipAudio = promisify(gunzip)
const languages = [
  { code: 'en', label: 'English', speechLocale: 'en-US' },
  { code: 'es', label: 'Español', speechLocale: 'es-ES' },
]
const languageCodes = new Set(languages.map(({ code }) => code))
const staticFiles = new Map([
  ['/v3', ['v3/index.html', 'text/html; charset=utf-8']],
  ['/v3/', ['v3/index.html', 'text/html; charset=utf-8']],
  ['/v3/app.js', ['v3/app.js', 'text/javascript; charset=utf-8']],
  ['/v3/media-warmup.js', ['v3/media-warmup.js', 'text/javascript; charset=utf-8']],
  ['/v3/contact-editor.js', ['v3/contact-editor.js', 'text/javascript; charset=utf-8']],
  ['/v3/auth.js', ['v3/auth.js', 'text/javascript; charset=utf-8']],
  ['/v3/netbridge-connectivity.js', ['v3/netbridge-connectivity.js', 'text/javascript; charset=utf-8']],
  ['/v3/push.js', ['v3/push.js', 'text/javascript; charset=utf-8']],
  ['/v3/sw.js', ['v3/sw.js', 'text/javascript; charset=utf-8']],
  ['/v3/icon.svg', ['v3/icon.svg', 'image/svg+xml']],
  ['/v3/manifest.webmanifest', ['v3/manifest.webmanifest', 'application/manifest+json']],
  ['/v3/speech-transport.js', ['v3/speech-transport.js', 'text/javascript; charset=utf-8']],
  ['/v3/styles.css', ['v3/styles.css', 'text/css; charset=utf-8']],
  ['/v3/index.html', ['v3/index.html', 'text/html; charset=utf-8']],
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/call', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/pcm.js', ['pcm.js', 'text/javascript; charset=utf-8']],
  ['/pcm-worklet.js', ['pcm-worklet.js', 'text/javascript; charset=utf-8']],
  ['/azure-client.js', ['azure-client.js', 'text/javascript; charset=utf-8']],
  ['/speech-client.js', ['speech-client.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/voices/en-heart.wav', ['voices/en-heart.wav', 'audio/wav']],
  ['/voices/en-adam.wav', ['voices/en-adam.wav', 'audio/wav']],
  ['/voices/es-dora.wav', ['voices/es-dora.wav', 'audio/wav']],
  ['/voices/es-alex.wav', ['voices/es-alex.wav', 'audio/wav']],
  ['/voices/es-santa.wav', ['voices/es-santa.wav', 'audio/wav']],
])
const maxBodyBytes = 4096
const maxTranslationLength = 600
const maxPendingTranslations = 6
const maxPendingRoomRequests = 12
const roomSettings = { maxParticipants: 2, emptyTimeout: 330, departureTimeout: 330 }
const roomActionLimits = { create: 10, check: 60, join: 30, heartbeat: 120, leave: 60, end: 60, token: 60 }

const responseHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self' ws: wss: https:; img-src 'self' data:; media-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
}

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function sendJson(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(data))
}

function respondToError(response, error) {
  if (error instanceof HttpError) {
    if (error.status === 413) response.setHeader('Connection', 'close')
    return sendJson(response, error.status, { error: error.message })
  }
  sendJson(response, 500, { error: 'Could not handle request.' })
}

function parseJson(text, limit = maxBodyBytes) {
  if (Buffer.byteLength(text) > limit) throw new HttpError(413, 'Request is too large.')
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Invalid JSON.')
  }
}

function readJson(request, limit = maxBodyBytes) {
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
    throw new HttpError(415, 'Use application/json.')
  }
  if (Number(request.headers['content-length']) > limit) {
    throw new HttpError(413, 'Request is too large.')
  }
  // Vercel may parse the body before invoking the function.
  if (request.body !== undefined) {
    if (typeof request.body === 'string' || Buffer.isBuffer(request.body)) {
      return parseJson(request.body.toString(), limit)
    }
    if (Buffer.byteLength(JSON.stringify(request.body)) > limit) {
      throw new HttpError(413, 'Request is too large.')
    }
    return request.body
  }
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('error', reject)
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new HttpError(413, 'Request is too large.'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (size > limit) return
      try {
        resolve(parseJson(Buffer.concat(chunks).toString('utf8'), limit))
      } catch (error) {
        reject(error)
      }
    })
  })
}

function isText(value, limit) {
  return typeof value === 'string' && value.length <= limit && value.trim().length > 0
}

function translationInput(data) {
  if (!isText(data?.text, maxTranslationLength)
    || !languageCodes.has(data.from) || !languageCodes.has(data.to)) {
    throw new HttpError(400, 'Provide text of 1–600 characters and supported language codes.')
  }
  return { text: data.text, from: data.from, to: data.to }
}

function parsePublicOrigin(raw) {
  if (!raw) return undefined
  const parsed = new URL(raw)
  if (!['http:', 'https:'].includes(parsed.protocol) || ![parsed.origin, `${parsed.origin}/`].includes(raw)) {
    throw new Error('PUBLIC_ORIGIN must be an HTTP or HTTPS origin.')
  }
  return parsed.origin
}

function originMatches(request, publicOrigin) {
  const origin = request.headers.origin
  if (!origin) return false
  if (publicOrigin) return origin === publicOrigin
  try {
    const parsed = new URL(origin)
    return parsed.origin === origin && parsed.host === request.headers.host && ['http:', 'https:'].includes(parsed.protocol)
  } catch {
    return false
  }
}

function rateLimiter(limit) {
  const rates = new Map()
  return (request) => {
    const now = Date.now()
    const address = clientAddress(request)
    let rate = rates.get(address)
    if (!rate || now >= rate.expires) {
      if (rates.size >= 2048) {
        for (const [key, entry] of rates) {
          if (now >= entry.expires) rates.delete(key)
        }
        if (rates.size >= 2048 && !rates.has(address)) {
          throw new HttpError(429, 'Service is busy. Try again shortly.')
        }
      }
      rate = { remaining: limit, expires: now + 60_000 }
      rates.set(address, rate)
    }
    if (rate.remaining <= 0) throw new HttpError(429, 'Rate limit reached. Try again shortly.')
    rate.remaining--
  }
}

function clientAddress(request) {
  if (process.env.VERCEL === '1') {
    const forwarded = request.headers['x-vercel-forwarded-for']
    if (typeof forwarded === 'string' && isIP(forwarded)) return forwarded
  }
  return request.socket?.remoteAddress ?? 'unknown'
}

function parseLiveKitUrl(raw) {
  if (!raw) return undefined
  const parsed = new URL(raw)
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)
    || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new Error('LIVEKIT_URL must be a LiveKit WebSocket or HTTP origin.')
  }
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:'
  if (parsed.protocol === 'https:') parsed.protocol = 'wss:'
  return parsed.origin
}

function parseSpeechUrl(raw) {
  if (!raw) return undefined
  const url = new URL(raw)
  if (url.username || url.password || url.search || url.hash || !['wss:', 'ws:'].includes(url.protocol)
    || (url.protocol === 'ws:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error('SPEECH_WS_URL must use a secure WebSocket URL, or localhost for development.')
  }
  return url.href
}

function speechToken(secret, room, member) {
  const now = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'HS256' })).toString('base64url')
  const body = Buffer.from(JSON.stringify({
    sub: member, room, aud: 'voicebridge-speech', iat: now, exp: now + 120,
  })).toString('base64url')
  const content = `${header}.${body}`
  return `${content}.${createHmac('sha256', secret).update(content).digest('base64url')}`
}

function checkAuthorization(provided, secret) {
  if (!secret || typeof provided !== 'string') return false
  const expected = Buffer.from(`Bearer ${secret}`)
  const actual = Buffer.from(provided)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function participantInput(input, role) {
  const defaultName = role === 'host' ? 'Host' : 'Guest'
  const name = input.name === undefined ? defaultName
    : typeof input.name === 'string' ? input.name.trim() : null
  const language = input.language ?? 'auto'
  if (!isText(name, 60) || /[\u0000-\u001f\u007f]/.test(name) || !(language === 'auto' || languageCodes.has(language))) {
    throw new HttpError(400, 'Provide a name of 1–60 characters and a supported language.')
  }
  return makeMembership({ role, name, language })
}

function membershipOutput(room, member) {
  const { session, role, name, language } = member
  return { room, session, role, name, language, heartbeatSeconds }
}

function providerRoom(room) {
  return `vb_${room}`
}

function failFor(code) {
  switch (code) {
    case 'ok': return
    case 'rate': throw new HttpError(429, 'Rate limit reached. Try again shortly.')
    case 'gone': throw new HttpError(410, 'This invitation or call has expired or ended.')
    case 'full': throw new HttpError(409, 'This call already has two participants.')
    case 'forbidden': throw new HttpError(403, 'This call session is not authorized.')
    default: throw new HttpError(503, 'The room service is temporarily unavailable.')
  }
}

function createApi({
  translator = process.env.TRANSLATION_URL || 'http://127.0.0.1:8766',
  translationApiKey = process.env.TRANSLATION_API_KEY,
  publicOrigin = process.env.PUBLIC_ORIGIN,
  liveKitUrl = process.env.LIVEKIT_URL,
  liveKitApiKey = process.env.LIVEKIT_API_KEY,
  liveKitApiSecret = process.env.LIVEKIT_API_SECRET,
  roomService,
  roomStore,
  azureSpeech = createAzureSpeech(),
  speechBudget,
  directSpeechEnabled = directMultilingualEnabled(),
  verifyDirectSpeechUser = verifiedUser,
  runDirectSpeechCall = (actor, id, signal) => runDirectCall(actor, 'media', { id }, {
    fetcher: (url, options) => fetch(url, {
      ...options,
      signal: AbortSignal.any([options.signal, AbortSignal.timeout(2500), ...(signal ? [signal] : [])]),
    }),
  }),
  directSpeechRecheckMs = 1000,
  speechWsUrl = process.env.SPEECH_WS_URL,
  speechTokenSecret = process.env.SPEECH_TOKEN_SECRET,
  strictAdmission = process.env.LIVEKIT_STRICT_ADMISSION === '1',
  cronSecret = process.env.CRON_SECRET,
  reconcileSponsorship = reconcileSponsoredCalls,
  legacyTextTranslation = process.env.ENABLE_LEGACY_TEXT_TRANSLATION === '1',
} = {}) {
  const translatorOrigin = new URL(translator)
  if (!['http:', 'https:'].includes(translatorOrigin.protocol)
    || translatorOrigin.username || translatorOrigin.password) {
    throw new Error('TRANSLATION_URL must use an HTTP or HTTPS endpoint without URL credentials.')
  }
  if (translationApiKey && translatorOrigin.protocol === 'http:'
    && !['127.0.0.1', 'localhost', '[::1]'].includes(translatorOrigin.hostname)) {
    throw new Error('Use HTTPS for a remote translator that requires TRANSLATION_API_KEY.')
  }
  const translateEndpoint = new URL('/translate', translatorOrigin)
  const expectedOrigin = parsePublicOrigin(publicOrigin)
  const roomUrl = parseLiveKitUrl(liveKitUrl)
  const speechUrl = parseSpeechUrl(speechWsUrl)
  const acceptanceOnly = isVoiceAcceptance({ ...process.env, LIVEKIT_URL: liveKitUrl })
  const speechReady = Boolean(!acceptanceOnly && speechUrl && speechTokenSecret && Buffer.byteLength(speechTokenSecret) >= 32)
  const configured = Boolean(!acceptanceOnly && roomUrl && liveKitApiKey && liveKitApiSecret)
  const ownsStore = roomStore === undefined && configured
  const store = ownsStore ? createRoomStore() : roomStore
  const liveKitReady = Boolean(configured && store)
  const budget = azureSpeech && liveKitReady ? (speechBudget ?? createSpeechBudget()) : null
  const azureReady = Boolean(budget)
  if (liveKitReady && !roomService) {
    roomService = new RoomServiceClient(
      roomUrl.replace(/^ws/, 'http'), liveKitApiKey, liveKitApiSecret, { requestTimeout: 8 },
    )
  }
  const limitTranslation = rateLimiter(240)
  let pendingTranslations = 0
  let pendingRooms = 0
  let sweeping = false

  async function run(action, input) {
    if (!store) throw new HttpError(503, 'Room persistence is not configured.')
    try {
      return await store.run(action, input)
    } catch {
      throw new HttpError(503, 'The room service is temporarily unavailable.')
    }
  }

  function rate(request, action) {
    const address = clientAddress(request)
    return { key: hashSecret(`${action}:${address}`), limit: roomActionLimits[action] }
  }

  async function removeParticipant(room, member) {
    try {
      await roomService.removeParticipant(providerRoom(room), member, {
        revokeTokenTs: BigInt(Math.floor(Date.now() / 1000) + 1),
      })
    } catch (error) {
      if (error.code !== 'not_found' && error.status !== 404) throw error
    }
  }

  async function deleteRoom(room) {
    try {
      await roomService.deleteRoom(providerRoom(room))
    } catch (error) {
      if (error.code !== 'not_found' && error.status !== 404) throw error
    }
    await run('deleted', { room })
  }

  async function cleanup(work) {
    if (!work || !roomService) return true
    const { room, members } = work
    try {
      if (work.delete) {
        // Delete first to close admission on a provider configured with automatic creation disabled.
        await deleteRoom(room)
        // A provider with revocation support can additionally invalidate refreshed or delayed tokens.
        await Promise.allSettled(members.map((member) => removeParticipant(room, member)))
      } else {
        const outcomes = await Promise.allSettled(members.map(async (memberId) => {
          await removeParticipant(room, memberId)
          await run('kicked', { room, memberId })
        }))
        return outcomes.every(({ status }) => status === 'fulfilled')
      }
      return true
    } catch {
      return false
    }
  }

  async function sweep() {
    if (!liveKitReady || sweeping) return
    sweeping = true
    try {
      const result = await run('sweep', {})
      failFor(result.code)
      const outcomes = await Promise.all(result.work.map(cleanup))
      if (!outcomes.every(Boolean)) throw new HttpError(503, 'Media cleanup is pending a retry.')
    } finally {
      sweeping = false
    }
  }

  function post(handler, { worker = false } = {}) {
    return async (request, response) => {
      for (const [name, value] of Object.entries(responseHeaders)) response.setHeader(name, value)
      try {
        if (request.method !== 'POST') throw new HttpError(405, 'Use POST.')
        if (worker) {
          if (!speechReady || !checkAuthorization(request.headers.authorization, speechTokenSecret)) {
            throw new HttpError(403, 'Worker is not authorized.')
          }
        } else if (!originMatches(request, expectedOrigin)) {
          throw new HttpError(403, 'Origin is not allowed.')
        }
        await handler(request, response)
      } catch (error) {
        respondToError(response, error)
      }
    }
  }

  const config = (request, response) => {
    for (const [name, value] of Object.entries(responseHeaders)) response.setHeader(name, value)
    if (!['GET', 'HEAD'].includes(request.method)) return sendJson(response, 405, { error: 'Use GET.' })
    sendJson(response, 200, { languages, liveKitReady, speechReady: speechReady || azureReady, strictAdmission, ...(azureReady && { voices: azureVoices }) })
  }

  function sessionInput(input) {
    if (typeof input?.room !== 'string' || !uuid.test(input.room) || typeof input?.session !== 'string'
      || !capability.test(input.session)) {
      throw new HttpError(400, 'Provide a valid call session.')
    }
    return { room: input.room, hash: hashSecret(input.session) }
  }

  const rooms = post(async (request, response) => {
    const input = await readJson(request)
    const action = input?.action
    if (!['create', 'check', 'join', 'heartbeat', 'leave', 'end'].includes(action)) {
      throw new HttpError(400, 'Provide a supported room operation.')
    }
    const actionRate = rate(request, action)
    if (action === 'create') {
      if (!liveKitReady) throw new HttpError(503, 'LiveKit and room persistence are not configured.')
      if (pendingRooms >= maxPendingRoomRequests) throw new HttpError(503, 'Calls are busy. Try again shortly.')
      const room = makeRoom()
      const member = participantInput(input, 'host')
      let reserved = false
      pendingRooms++
      try {
        const created = await run('create', {
          room: room.id, inviteHash: room.hash, recoveryV22: true,
          member: { id: member.id, hash: member.hash, name: member.name, language: member.language },
          rate: actionRate,
        })
        failFor(created.code)
        reserved = true
        const provisioned = await roomService.createRoom({ name: providerRoom(room.id), ...roomSettings })
        if (provisioned?.maxParticipants !== undefined && provisioned.maxParticipants !== roomSettings.maxParticipants) {
          throw new Error('Could not configure the call capacity.')
        }
        const result = await run('activate', { room: room.id })
        failFor(result.code)
        return sendJson(response, 200, {
          ...membershipOutput(room.id, member), invite: room.invite, inviteExpiresAt: created.inviteExpiresAt,
        })
      } catch (error) {
        // A provider timeout can hide successful creation. Tombstone the room and attempt removal.
        if (reserved) {
          await run('abort', { room: room.id }).catch(() => {})
          await deleteRoom(room.id).catch(() => {})
        } else if (error instanceof HttpError) {
          throw error
        }
        throw new HttpError(503, 'The call service is temporarily unavailable.')
      } finally {
        pendingRooms--
      }
    }
    if (action === 'check' || action === 'join') {
      if (typeof input.invite !== 'string' || !capability.test(input.invite)) {
        throw new HttpError(410, 'This invitation or call has expired or ended.')
      }
      const member = action === 'join' ? participantInput(input, 'guest') : null
      const result = await run(action, {
        inviteHash: hashSecret(input.invite), rate: actionRate, singleUse: true,
        ...(member && { member: { id: member.id, hash: member.hash, name: member.name, language: member.language } }),
      })
      await cleanup(result.cleanup)
      failFor(result.code)
      if (!member) return sendJson(response, 200, { status: 'open' })
      return sendJson(response, 200, membershipOutput(result.room, member))
    }
    const session = sessionInput(input)
    const result = await run(action, { ...session, rate: actionRate })
    const cleaned = await cleanup(result.cleanup)
    failFor(result.code)
    const status = result.ended || action === 'end' ? 'ended' : action === 'leave' ? 'left' : 'open'
    sendJson(response, 200, { status, ...(!cleaned && { mediaCleanupPending: true }) })
  })

  const token = post(async (request, response) => {
    const session = sessionInput(await readJson(request))
    if (!liveKitReady) throw new HttpError(503, 'LiveKit is not configured.')
    const result = await run('token', { ...session, rate: rate(request, 'token') })
    const cleaned = await cleanup(result.cleanup)
    failFor(result.code)
    if (!cleaned) throw new HttpError(503, 'The call is clearing an expired connection. Try again shortly.')
    const member = result.member
    const name = providerRoom(session.room)
    try {
      const access = new AccessToken(liveKitApiKey, liveKitApiSecret, {
        ttl: tokenSeconds, identity: member.id, name: member.name,
      })
      access.addGrant({
        roomJoin: true,
        room: name,
        canPublish: true,
        canPublishSources: [TrackSource.MICROPHONE],
        canSubscribe: true,
        canPublishData: true,
      })
      const jwt = await access.toJwt()
      const authorized = await run('token', session)
      failFor(authorized.code)
      sendJson(response, 200, {
        url: roomUrl, token: jwt,
        ...(azureReady ? { speech: { transport: 'azure', speaker: member.id } } : speechReady && { speech: { url: speechUrl, token: speechToken(speechTokenSecret, session.room, member.id) } }),
      })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(503, 'The call service is temporarily unavailable.')
    }
  })

  const azureHandler = (direct = false) => post(async (request, response) => {
    if (direct && !directSpeechEnabled) throw new HttpError(503, 'Direct multilingual calling is unavailable.')
    if (!azureReady) throw new HttpError(503, 'Azure speech is not configured.')
    const input = await readJson(request, 220_000)
    const session = direct ? null : sessionInput(input)
    let callCheck
    let lastAuthorized = 0
    let pendingCheck
    const authorize = async (signal) => {
      if (!direct) return failFor((await run('token', { ...session, rate: rate(request, 'token') })).code)
      try {
        if (!callCheck) {
          const token = readBearer(request)
          if (!token) throw new AuthError()
          const user = await verifyDirectSpeechUser(token)
          callCheck = createMultilingualCallCheck({ callId: input.id, user, loadCall: runDirectSpeechCall })
        }
        pendingCheck ??= callCheck(signal).then(() => { lastAuthorized = Date.now() })
          .finally(() => { pendingCheck = null })
        await pendingCheck
      } catch (error) {
        if (error instanceof AuthError || error instanceof MultilingualAccessError) {
          throw new HttpError(error.status, error.message)
        }
        throw error
      }
    }
    const { from, to, voice, audio, encoding = 'pcm' } = input
    if (!(from === 'auto' || languageCodes.has(from)) || !languageCodes.has(to)
      || (voice !== undefined && !azureVoices.some(item => item.id === voice && item.language === to))
      || !['pcm', 'gzip'].includes(encoding) || typeof audio !== 'string' || audio.length > Math.ceil(maxPcm / 3) * 4
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(audio) || audio.length % 4 !== 0) {
      throw new HttpError(400, 'Provide bounded PCM and supported speech settings.')
    }
    await authorize()
    let pcm = Buffer.from(audio, 'base64')
    if (encoding === 'gzip') {
      try { pcm = await unzipAudio(pcm, { maxOutputLength: maxPcm }) } catch {
        throw new HttpError(400, 'Invalid compressed speech audio.')
      }
    }
    if (pcm.length < 3200 || pcm.length > maxPcm || pcm.length % 2 !== 0) {
      throw new HttpError(400, 'Invalid PCM length.')
    }

    let lease
    try { lease = await reserveSpeech(budget, pcm.length) } catch {
      throw new HttpError(503, 'Speech quota verification is unavailable.')
    }
    if (lease.outcome === 'busy') throw new HttpError(429, 'Translation is busy. Take turns speaking.')
    if (lease.outcome !== 'ok') throw new HttpError(429, 'The translation allowance is exhausted. Original voice is available.')

    const controller = new AbortController()
    const abort = () => controller.abort()
    response.once('close', abort)
    let watchTimer
    let authorizationLost = false
    const watchCall = async () => {
      if (controller.signal.aborted) return
      try {
        await authorize(controller.signal)
      } catch {
        if (!controller.signal.aborted) authorizationLost = true
        abort()
      }
      if (!controller.signal.aborted) watchTimer = setTimeout(watchCall, directSpeechRecheckMs)
    }
    const send = (data) => {
      if (!response.destroyed && !controller.signal.aborted) response.write(JSON.stringify(data) + '\n')
    }
    const sendAudio = pcm => {
      for (let i = 0; i < pcm.length && !controller.signal.aborted; i += 8192) {
        send({ type: 'audio', pcm: pcm.subarray(i, i + 8192).toString('base64') })
      }
    }
    try {
      if (response.destroyed) return
      if (direct) {
        if (Date.now() - lastAuthorized >= directSpeechRecheckMs) await authorize(controller.signal)
        watchTimer = setTimeout(watchCall, directSpeechRecheckMs)
      }
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' })
      const result = await azureSpeech.recognize(pcm, from, to, (text) => {
        send({ type: 'partial', text, from: from === 'auto' ? undefined : from, to })
      }, controller.signal)
      await authorize(direct ? controller.signal : undefined)
      if (response.destroyed || (direct && controller.signal.aborted)) return response.end()
      if (result?.error) send({ type: 'error', code: result.error })
      if (!result?.text || !result.source) return response.end()
      send({ type: 'recognized', text: result.text, from: result.source, to })
      if (!result.translation && result.source !== to) {
        send({ type: 'error', code: 'unavailable' })
        return response.end()
      }
      const translation = result.source === to ? result.text : result.translation
      send({ type: 'translated', text: result.text, from: result.source, to, translation })
      if (!response.destroyed && result.source !== to) {
        const audioResult = await azureSpeech.synthesize(translation, to, voice, sendAudio, controller.signal)
        await authorize(direct ? controller.signal : undefined)
        if (audioResult.pcm) sendAudio(audioResult.pcm)
        if (audioResult.error) send({ type: 'error', code: audioResult.error })
      }
      response.end()
    } catch (error) {
      if (response.destroyed) return
      if (!response.headersSent) {
        if (error instanceof HttpError) throw error
        throw new HttpError(503, 'Azure speech is temporarily unavailable.')
      }
      if (authorizationLost) response.write(JSON.stringify({ type: 'error', code: 'call-unavailable' }) + '\n')
      else send({ type: 'error', code: 'unavailable' })
      response.end()
    } finally {
      clearTimeout(watchTimer)
      if (direct) abort()
      response.off('close', abort)
      try { await lease.release() } catch { /* the durable lease expires safely */ }
    }
  })

  const azure = azureHandler()
  const directAzure = azureHandler(true)

  const speech = post(async (request, response) => {
    const input = await readJson(request)
    if (typeof input?.room !== 'string' || !uuid.test(input.room)
      || typeof input?.member !== 'string' || !uuid.test(input.member)) {
      throw new HttpError(400, 'Provide a valid room and membership.')
    }
    const result = await run('authorize', { room: input.room, memberId: input.member })
    await cleanup(result.cleanup)
    failFor(result.code)
    sendJson(response, 200, { status: 'open' })
  }, { worker: true })

  const maintenance = async (request, response) => {
    for (const [name, value] of Object.entries(responseHeaders)) response.setHeader(name, value)
    try {
      if (request.method !== 'GET') throw new HttpError(405, 'Use GET.')
      if (!cronSecret || Buffer.byteLength(cronSecret) < 32
        || !checkAuthorization(request.headers.authorization, cronSecret)) {
        throw new HttpError(403, 'Maintenance is not authorized.')
      }
      await Promise.all([
        sweep(),
        maintainPush(),
        reconcileSponsorship(),
        process.env.ENABLE_V3_SWEEP === '1' ? sweepDirectCalls() : undefined,
      ])
      recordSecurityEvent('maintenance.completed')
      sendJson(response, 200, { status: 'ok' })
    } catch (error) {
      if (!(error instanceof HttpError) || error.status >= 500) recordSecurityEvent('maintenance.failed')
      respondToError(response, error)
    }
  }

  const translate = post(async (request, response) => {
    if (acceptanceOnly || !legacyTextTranslation) throw new HttpError(404, 'Page not found.')
    limitTranslation(request)
    const input = translationInput(await readJson(request))
    if (input.from === input.to) return sendJson(response, 200, { translation: input.text })
    if (pendingTranslations >= maxPendingTranslations) {
      throw new HttpError(503, 'Translation is busy. Try again shortly.')
    }

    pendingTranslations++
    try {
      const headers = { 'Content-Type': 'application/json' }
      if (translationApiKey) headers.Authorization = `Bearer ${translationApiKey}`
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await fetch(translateEndpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(input),
            redirect: 'error',
            signal: AbortSignal.timeout(12_000),
          })
          if (!result.ok) {
            await result.body?.cancel()
            console.warn('Translator HTTP status', result.status)
            if (result.status < 500 && result.status !== 429) {
              throw new HttpError(503, 'Translation service rejected the request.')
            }
            throw new Error('Translator temporarily unavailable')
          }
          const { translation } = await result.json()
          if (!isText(translation, 2000)) throw new Error('Invalid translation output.')
          return sendJson(response, 200, { translation })
        } catch (error) {
          if (error instanceof HttpError || attempt === 1) throw error
          await new Promise(resolve => setTimeout(resolve, 350))
        }
      }
    } catch {
      throw new HttpError(503, 'Translation is temporarily unavailable.')
    } finally {
      pendingTranslations--
    }
  })
  return {
    config, rooms, token, translate, speech, azure, directAzure, maintenance, sweep,
    close: () => { if (ownsStore) store?.close?.() },
  }
}

export const apiHandlers = createApi()

export function createVoiceBridge(options) {
  // Browser SDK assets are needed only by the standalone HTTP server.
  // Vercel serves the copies generated by build.mjs, not these node_modules paths.
  const require = createRequire(import.meta.url)
  const browserScripts = new Map([
    ['/livekit-client.umd.min.js', require.resolve('livekit-client')],
    ['/v3/supabase.js', require.resolve('@supabase/supabase-js/dist/umd/supabase.js')],
  ])
  const handlers = options ? createApi(options) : apiHandlers
  const assets = options?.assets ?? new URL('./public/', import.meta.url)
  const routes = new Map([
    ['/api/v3/connectivity', connectivity],
    ['/api/direct-calls', directCalls],
    ['/api/push', push],
    ['/api/messages', messagesHandler],
    ['/api/verification', verificationHandler],
    ['/api/direct-media', directMedia],
    ['/api/identity', identityHandler],
    ['/api/identity-config', identityConfig],
    ['/api/v3/identity-config', identityConfig],
    ['/api/config', handlers.config],
    ['/api/rooms', handlers.rooms],
    ['/api/token', handlers.token],
    ['/api/translate', handlers.translate],
    ['/api/speech', handlers.speech],
    ['/api/azure', handlers.azure],
    ['/api/direct-azure', handlers.directAzure],
    ['/api/maintenance', handlers.maintenance],
  ])
  const server = http.createServer({
    requestTimeout: 15_000,
    headersTimeout: 10_000,
    connectionsCheckingInterval: 5_000,
  }, async (request, response) => {
    try {
      const { pathname } = new URL(request.url, 'http://localhost')
      const route = routes.get(pathname)
      if (route) return await route(request, response)
      for (const [name, value] of Object.entries(responseHeaders)) response.setHeader(name, value)
      if ((pathname === '/v3' || pathname === '/v3/' || pathname === '/v3/index.html')
        && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress)) {
        try {
          const authOrigin = new URL(process.env.SUPABASE_URL)
          if (authOrigin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(authOrigin.hostname)) {
            response.setHeader('Content-Security-Policy', responseHeaders['Content-Security-Policy']
              .replace('connect-src', `connect-src ${authOrigin.origin}`))
          }
        } catch { /* No local auth origin configured. */ }
      }
      if (!['GET', 'HEAD'].includes(request.method)) throw new HttpError(405, 'Use GET.')
      if (pathname === '/health') return sendJson(response, 200, { status: 'ok' })
      const file = staticFiles.get(pathname)
      const script = browserScripts.get(pathname)
      if (!file && !script) throw new HttpError(404, 'Page not found.')
      const source = script ?? new URL(file[0], assets)
      const contentType = script ? 'text/javascript; charset=utf-8' : file[1]
      const content = await readFile(source)
      response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': content.length })
      response.end(request.method === 'HEAD' ? undefined : content)
    } catch (error) {
      if (error.code === 'ENOENT') return sendJson(response, 404, { error: 'Page not found.' })
      respondToError(response, error)
    }
  })
  server.maxConnections = 512
  if (options) server.on('close', handlers.close)
  return server
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  const port = Number(process.env.PORT || 8080)
  const server = createVoiceBridge()
  const sweeper = setInterval(() => {
    apiHandlers.sweep().catch(() => console.warn('Room cleanup will retry.'))
  }, 30_000).unref()
  server.on('close', () => clearInterval(sweeper))
  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`VoiceBridge listening on port ${server.address().port}`)
  })
  process.once('SIGTERM', () => server.close())
  process.once('SIGINT', () => server.close())
}
