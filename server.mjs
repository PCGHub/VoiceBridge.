import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import { AccessToken, RoomConfiguration, RoomServiceClient, TrackSource } from 'livekit-server-sdk'

const require = createRequire(import.meta.url)
const liveKitBrowserSdk = require.resolve('livekit-client')
const languages = [
  { code: 'en', label: 'English', speechLocale: 'en-US' },
  { code: 'es', label: 'Español', speechLocale: 'es-ES' },
]
const languageCodes = new Set(languages.map(({ code }) => code))
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
])
const maxBodyBytes = 4096
const maxTranslationLength = 600
const maxPendingTranslations = 6
const maxPendingRoomRequests = 12
const roomSettings = { maxParticipants: 2, emptyTimeout: 60, departureTimeout: 20 }
const invitation = /^[A-Za-z0-9_-]{43}$/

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

function parseJson(text) {
  if (Buffer.byteLength(text) > maxBodyBytes) throw new HttpError(413, 'Request is too large.')
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(400, 'Invalid JSON.')
  }
}

function readJson(request) {
  if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
    throw new HttpError(415, 'Use application/json.')
  }
  if (Number(request.headers['content-length']) > maxBodyBytes) {
    throw new HttpError(413, 'Request is too large.')
  }
  // Vercel may parse the body before invoking the function.
  if (request.body !== undefined) {
    if (typeof request.body === 'string' || Buffer.isBuffer(request.body)) {
      return parseJson(request.body.toString())
    }
    if (Buffer.byteLength(JSON.stringify(request.body)) > maxBodyBytes) {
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
      if (size > maxBodyBytes) {
        reject(new HttpError(413, 'Request is too large.'))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (size > maxBodyBytes) return
      try {
        resolve(parseJson(Buffer.concat(chunks).toString('utf8')))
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
    const address = request.socket.remoteAddress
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

function createApi({
  translator = process.env.TRANSLATION_URL || 'http://127.0.0.1:8766',
  translationApiKey = process.env.TRANSLATION_API_KEY,
  publicOrigin = process.env.PUBLIC_ORIGIN,
  liveKitUrl = process.env.LIVEKIT_URL,
  liveKitApiKey = process.env.LIVEKIT_API_KEY,
  liveKitApiSecret = process.env.LIVEKIT_API_SECRET,
  roomService,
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
  const liveKitReady = Boolean(roomUrl && liveKitApiKey && liveKitApiSecret)
  if (liveKitReady && !roomService) {
    roomService = new RoomServiceClient(
      roomUrl.replace(/^ws/, 'http'), liveKitApiKey, liveKitApiSecret, { requestTimeout: 8 },
    )
  }
  const limitTranslation = rateLimiter(240)
  const limitTokens = rateLimiter(30)
  let pendingTranslations = 0
  let pendingRooms = 0

  function post(handler) {
    return async (request, response) => {
      for (const [name, value] of Object.entries(responseHeaders)) response.setHeader(name, value)
      try {
        if (request.method !== 'POST') throw new HttpError(405, 'Use POST.')
        if (!originMatches(request, expectedOrigin)) throw new HttpError(403, 'Origin is not allowed.')
        await handler(request, response)
      } catch (error) {
        respondToError(response, error)
      }
    }
  }

  const config = (request, response) => {
    for (const [name, value] of Object.entries(responseHeaders)) response.setHeader(name, value)
    if (!['GET', 'HEAD'].includes(request.method)) return sendJson(response, 405, { error: 'Use GET.' })
    sendJson(response, 200, { languages, liveKitReady })
  }

  const token = post(async (request, response) => {
    limitTokens(request)
    const input = await readJson(request)
    if (typeof input?.room !== 'string' || !invitation.test(input.room)) {
      throw new HttpError(400, 'Use a valid 43-character invitation token.')
    }
    if (!liveKitReady) throw new HttpError(503, 'LiveKit is not configured.')
    if (pendingRooms >= maxPendingRoomRequests) throw new HttpError(503, 'Calls are busy. Try again shortly.')

    const name = `vb_${input.room}`
    pendingRooms++
    try {
      const room = await roomService.createRoom({ name, ...roomSettings })
      if (room?.maxParticipants !== undefined && room.maxParticipants !== roomSettings.maxParticipants) {
        throw new HttpError(503, 'Could not configure the call capacity.')
      }
      if (room?.numParticipants >= roomSettings.maxParticipants) {
        throw new HttpError(409, 'This call already has two participants.')
      }
      const access = new AccessToken(liveKitApiKey, liveKitApiSecret, { ttl: 120, identity: randomUUID() })
      access.addGrant({
        roomJoin: true,
        room: name,
        canPublish: true,
        canPublishSources: [TrackSource.MICROPHONE],
        canSubscribe: true,
        canPublishData: true,
      })
      // Delayed joins can arrive after an empty room expires. Preserve the room limit on recreation.
      access.roomConfig = new RoomConfiguration(roomSettings)
      sendJson(response, 200, { url: roomUrl, token: await access.toJwt() })
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(503, 'The call service is temporarily unavailable.')
    } finally {
      pendingRooms--
    }
  })

  const translate = post(async (request, response) => {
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
  return { config, token, translate }
}

export const apiHandlers = createApi()

export function createVoiceBridge(options) {
  const handlers = options ? createApi(options) : apiHandlers
  const assets = options?.assets ?? new URL('./public/', import.meta.url)
  const routes = new Map([
    ['/api/config', handlers.config],
    ['/api/token', handlers.token],
    ['/api/translate', handlers.translate],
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
      if (!['GET', 'HEAD'].includes(request.method)) throw new HttpError(405, 'Use GET.')
      if (pathname === '/health') return sendJson(response, 200, { status: 'ok' })
      const file = staticFiles.get(pathname)
      const isSdk = pathname === '/livekit-client.umd.min.js'
      if (!file && !isSdk) throw new HttpError(404, 'Page not found.')
      const source = isSdk ? liveKitBrowserSdk : new URL(file[0], assets)
      const contentType = isSdk ? 'text/javascript; charset=utf-8' : file[1]
      const content = await readFile(source)
      response.writeHead(200, { 'Content-Type': contentType, 'Content-Length': content.length })
      response.end(request.method === 'HEAD' ? undefined : content)
    } catch (error) {
      if (error.code === 'ENOENT') return sendJson(response, 404, { error: 'Page not found.' })
      respondToError(response, error)
    }
  })
  server.maxConnections = 512
  return server
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  const port = Number(process.env.PORT || 8080)
  const server = createVoiceBridge()
  server.listen(port, process.env.HOST || '0.0.0.0', () => {
    console.log(`VoiceBridge listening on port ${server.address().port}`)
  })
  process.once('SIGTERM', () => server.close())
  process.once('SIGINT', () => server.close())
}
