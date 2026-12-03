import { publicAuthConfig } from '../auth.mjs';
import { directMediaEnabled, directMultilingualEnabled } from '../direct-call-service.mjs';

export default function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Type', 'application/json');
  const send = (status, data) => {
    response.statusCode = status;
    response.end(JSON.stringify(data));
  };
  if (request.method !== 'GET') return send(405, { error: 'Use GET.' });
  try {
    return send(200, { ...publicAuthConfig(), directVoice: directMediaEnabled(), directMultilingual: directMediaEnabled() && directMultilingualEnabled() });
  } catch {
    return send(503, { error: 'Account service unavailable.' });
  }
}
