import { createIdentityService, IdentityError } from '../accounts.mjs';
import { AuthError, readBearer } from '../auth.mjs';
import { readRequest } from '../read-request.mjs';

export default async function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Type', 'application/json');
  const send = (status, data) => {
    response.statusCode = status;
    response.end(JSON.stringify(data));
  };
  if (request.method !== 'POST') return send(405, { error: 'Use POST.' });
  const token = readBearer(request);
  if (!token) return send(401, { error: 'Sign in required.' });

  let input = {};
  if ((request.body != null && request.body !== '') || Number(request.headers['content-length']) > 0
    || request.headers['transfer-encoding']) {
    try {
      input = await readRequest(request);
    } catch {
      return send(400, { error: 'Invalid request.' });
    }
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || ![undefined, 'assign', 'lookup'].includes(input.action)) {
    return send(400, { error: 'Invalid request.' });
  }

  try {
    const service = createIdentityService();
    const data = input.action === 'lookup' ? await service.lookup(token, input.pun) : await service.assign(token);
    return send(200, data);
  } catch (error) {
    if (error instanceof AuthError || error instanceof IdentityError) {
      return send(error.status, { error: error.message });
    }
    return send(503, { error: 'Identity service unavailable.' });
  }
}
