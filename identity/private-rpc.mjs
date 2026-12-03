import { supabaseOrigin, supabaseServiceHeaders } from './auth.mjs';

export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createPrivateRpc({ url, serviceKey, fetcher = fetch }) {
  return async (operation, args = {}) => {
    const response = await fetcher(new URL('/rest/v1/rpc/' + operation, supabaseOrigin(url)), {
      method: 'POST',
      headers: { ...supabaseServiceHeaders(serviceKey), 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Private storage unavailable');
    }
    return response.status === 204 ? null : response.json();
  };
}

export function preparePrivateResponse(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('Vary', 'Authorization');
  return (status, data) => {
    response.statusCode = status;
    response.end(JSON.stringify(data));
  };
}
