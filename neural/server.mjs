import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { BatchTranslator, TranslatorBacking } from '@browsermt/bergamot-translator'

const require = createRequire(import.meta.url)
const models = [
  { from: 'en', to: 'es', packageName: '@langle/mt-en-es', sample: 'Good morning.' },
  { from: 'es', to: 'en', packageName: '@langle/mt-es-en', sample: 'Buenos días.' },
]
const host = process.env.NEURAL_HOST || '127.0.0.1'
const port = Number(process.env.NEURAL_PORT || process.env.PORT || 8771)
const key = process.env.NEURAL_TRANSLATION_API_KEY
const maxBody = 4096
const maxText = 1000
const maxPending = 4

if (!['127.0.0.1', '::1', 'localhost'].includes(host) && (!key || key.length < 32)) {
  throw new Error('Set NEURAL_TRANSLATION_API_KEY to at least 32 characters before binding externally.')
}

function verify(buffer, { size, sha256 }) {
  if (buffer.length !== size || createHash('sha256').update(buffer).digest('hex') !== sha256) {
    throw new Error('Bergamot model integrity check failed.')
  }
  return buffer
}

async function loadFile(directory, spec) {
  const parts = await Promise.all(spec.parts.map(async part => {
    if (basename(part.path) !== part.path || ['.', '..'].includes(part.path)) {
      throw new Error('Invalid model manifest path.')
    }
    return verify(await readFile(join(directory, part.path)), part)
  }))
  const data = verify(parts.length === 1 ? parts[0] : Buffer.concat(parts), spec)
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
}

class LocalModels extends TranslatorBacking {
  async loadModelRegistery() {
    return models
  }

  async loadTranslationModel({ from, to }) {
    const spec = models.find(item => item.from === from && item.to === to)
    if (!spec) throw new Error('Unsupported Bergamot language pair.')
    const manifestPath = require.resolve(`${spec.packageName}/manifest.json`)
    const { files, from: source, to: target, gemmPrecision } = JSON.parse(await readFile(manifestPath, 'utf8'))
    if (source !== from || target !== to || gemmPrecision !== 'int8shiftAlphaAll') {
      throw new Error('Unsupported Bergamot model format.')
    }
    const directory = dirname(manifestPath)
    const [model, shortlist, vocab] = await Promise.all(
      [files.model, files.lex, files.vocab].map(file => loadFile(directory, file)),
    )
    return { model, shortlist, vocabs: [vocab], config: { 'gemm-precision': gemmPrecision } }
  }
}

const routes = new Map()
function restartWorker() {
  console.error('A Bergamot inference worker stopped responding.')
  process.exit(1)
}

const options = { workers: 1, batchSize: 1, cacheSize: 0, useNativeIntGemm: false }
const backing = new LocalModels(options)
backing.onerror = restartWorker
const translator = new BatchTranslator(options, backing)
translator.onerror = restartWorker
const startupTimeout = setTimeout(() => {
  console.error('Bergamot did not become ready.')
  process.exit(1)
}, 60_000)

try {
  for (const { from, to, sample } of models) {
    // Warm both models in one WASM worker so the decoder workspace stays shared.
    const result = await translator.translate({ from, to, text: sample, html: false })
    if (!result.target.text || result.target.text === sample) throw new Error('Bergamot warmup failed.')
    backing.buffers.clear()
    routes.set(`${from}:${to}`, { translator, pending: 0 })
  }
} catch {
  console.error('Bergamot startup failed. Check the pinned engine and model dependencies.')
  process.exit(1)
} finally {
  clearTimeout(startupTimeout)
}

const expected = key ? Buffer.from(`Bearer ${key}`) : null
function authorized(request) {
  if (!expected) return true
  const actual = Buffer.from(request.headers.authorization || '')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function json(response, status, value) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  response.end(JSON.stringify(value))
}

async function readInput(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size <= maxBody) chunks.push(chunk)
  }
  if (size > maxBody) return null
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
}

const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (request, response) => {
  if (request.url === '/health' && request.method === 'GET') {
    return json(response, 200, { ok: true, engine: 'bergamot' })
  }
  if (request.url !== '/translate' || request.method !== 'POST') {
    return json(response, 404, { error: 'Not found.' })
  }
  if (!authorized(request)) return json(response, 401, { error: 'Unauthorized.' })
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') {
    return json(response, 415, { error: 'Use application/json.' })
  }
  if (Number(request.headers['content-length']) > maxBody) {
    response.setHeader('Connection', 'close')
    return json(response, 413, { error: 'Translation input too large.' })
  }
  let input
  try {
    input = await readInput(request)
  } catch {
    return json(response, 400, { error: 'Invalid translation input.' })
  }
  const { from, to, text } = input || {}
  const route = typeof from === 'string' && typeof to === 'string' && routes.get(`${from}:${to}`)
  if (!route || typeof text !== 'string' || !text.trim() || text.length > maxText || text.includes('\0')) {
    return json(response, 400, { error: 'Unsupported language pair or translation input.' })
  }
  if (route.pending >= maxPending) return json(response, 503, { error: 'Translation engine busy.' })
  route.pending++
  const inferenceTimeout = setTimeout(restartWorker, 8000)
  try {
    const { target } = await route.translator.translate({ from, to, text, html: false })
    return json(response, 200, { translation: target.text.trim(), engine: 'bergamot' })
  } catch {
    return json(response, 503, { error: 'Translation engine unavailable.' })
  } finally {
    clearTimeout(inferenceTimeout)
    route.pending--
  }
})
server.maxConnections = 32
server.listen(port, host, () => console.log(`Bergamot translation ready on port ${port}.`))
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => server.close(() => translator.delete()))
}
