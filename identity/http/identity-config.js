import { publicAuthConfig } from '../auth.mjs';
import { directMediaEnabled, directMultilingualEnabled, publicDirectMediaEndpoint } from '../direct-call-service.mjs';

export default function handler(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Type', 'application/json');
  const send = (status, data) => {
    response.statusCode = status;
    response.end(JSON.stringify(data));
  };
  if (request.method !== 'GET') return send(405, { error: 'Use GET.' });
  try {
    return send(200, { ...publicAuthConfig(), directVoice: directMediaEnabled(), directMultilingual: directMediaEnabled() && directMultilingualEnabled(), mediaWarmupUrl: publicDirectMediaEndpoint() });
  } catch (error) {
    // Only fixed reason codes reach runtime logs. Never log the config, request or exception.
    const code = [
      'VOICEBRIDGE_AUTH_URL_MISSING', 'VOICEBRIDGE_AUTH_URL_INVALID',
      'VOICEBRIDGE_AUTH_PUBLIC_KEY_MISSING', 'VOICEBRIDGE_AUTH_PUBLIC_KEY_INVALID',
    ].includes(error?.code) ? error.code : 'VOICEBRIDGE_AUTH_CONFIG_UNAVAILABLE';
    console.warn('[identity-config]', code);
    return send(503, { code, error: 'Account service unavailable.' });
  }
}
