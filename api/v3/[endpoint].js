import connectivity from '../../identity/http/connectivity.js'
import push from '../../identity/http/push.js'
import directCalls from '../../identity/http/direct-calls.js'
import directMedia from '../../identity/http/direct-media.js'
import identityConfig from '../../identity/http/identity-config.js'
import identity from '../../identity/http/identity.js'
import messages from '../../identity/http/messages.js'
import verification from '../../identity/http/verification.js'
import { apiHandlers } from '../../server.mjs'

const routes = new Map([
  ['connectivity', connectivity],
  ['direct-azure', apiHandlers.directAzure],
  ['direct-calls', directCalls],
  ['push', push],
  ['direct-media', directMedia],
  ['identity-config', identityConfig],
  ['identity', identity],
  ['messages', messages],
  ['verification', verification],
])

export default async function handleV3(request, response) {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname
  const endpoint = /^\/api\/(?:v3\/)?([a-z-]+)\/?$/.exec(path)?.[1]
  const handler = routes.get(endpoint)
  if (handler) return handler(request, response)
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Content-Type', 'application/json')
  response.statusCode = 404
  response.end(JSON.stringify({ error: 'Not found' }))
}
