import { queuePush } from '../push.mjs';
import { AuthError, readBearer, verifiedUser } from '../auth.mjs';
import { normalizePun } from '../pun.mjs';
import { createPrivateRpc, preparePrivateResponse, uuidPattern } from '../private-rpc.mjs';
import { readRequest } from '../read-request.mjs';

const pageSize = 100;
const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

function readCursor(request) {
  const url = new URL(request.url ?? '/', 'https://voicebridge.invalid');
  const cursor = url.searchParams.get('before');
  if (cursor === null) return {};
  if (cursor.length > 128 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;

  const parts = Buffer.from(cursor, 'base64url').toString().split('|');
  const [time, id] = parts;
  if (parts.length !== 2 || !dateTime.test(time) || !Number.isFinite(Date.parse(time)) || !uuidPattern.test(id)) {
    return null;
  }
  return { p_before_time: time, p_before_id: id };
}

const messageErrors = {
  invalid: [400, 'Invalid recipient or message.'],
  conflict: [409, 'This send key was already used for a different message.'],
  identity_required: [403, 'A PUN is required.'],
  recipient_unavailable: [404, 'Recipient unavailable.'],
  limited: [429, 'Please wait before sending more messages.'],
};

export function createMessagesHandler({
  url = process.env.SUPABASE_URL,
  serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
  fetcher = fetch,
  authenticate = token => verifiedUser(token, { url, fetcher }),
  rpc = createPrivateRpc({ url, serviceKey, fetcher }),
} = {}) {
  return async (request, response) => {
    const send = preparePrivateResponse(response);
    if (request.method !== 'GET' && request.method !== 'POST') {
      response.setHeader('Allow', 'GET, POST');
      return send(405, { error: 'Use GET or POST.' });
    }
    const token = readBearer(request);
    if (!token) return send(401, { error: 'Sign in required.' });

    try {
      const user = await authenticate(token);
      if (request.method === 'GET') {
        const before = readCursor(request);
        if (!before) return send(400, { error: 'Invalid message history cursor.' });
        const records = await rpc('v3_message_list', { p_user: user.id, ...before });
        const messages = records.slice(0, pageSize);
        const last = messages.at(-1);
        const nextCursor = records.length > pageSize
          ? Buffer.from(last.created_at + '|' + last.id).toString('base64url')
          : null;
        return send(200, { messages, nextCursor });
      }

      if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
        return send(415, { error: 'Use application/json.' });
      }
      let input;
      try {
        input = await readRequest(request);
      } catch (error) {
        return send(error.message === 'Request too large' ? 413 : 400, { error: 'Invalid request.' });
      }
      const pun = normalizePun(input.pun);
      const body = typeof input.body === 'string' ? input.body.trim() : '';
      const headerKey = request.headers['idempotency-key'];
      const key = headerKey ?? input.idempotencyKey;
      if (typeof key !== 'string' || !uuidPattern.test(key)
        || (headerKey !== undefined && input.idempotencyKey !== undefined && headerKey !== input.idempotencyKey)) {
        return send(400, { error: 'A valid message idempotency key is required.' });
      }
      if (!pun || !body || body.includes('\0') || [...body].length > 2000) {
        return send(400, { error: 'Invalid recipient or message.' });
      }
      const result = await rpc('v3_message_send', { p_sender: user.id, p_pun: pun, p_body: body, p_key: key });
      if (result.status === 'created' || result.status === 'replayed') {
        queuePush(result.message?.id);
        return send(result.status === 'created' ? 201 : 200, { message: result.message });
      }
      const [status, message] = messageErrors[result.status] ?? [503, 'Messaging service unavailable.'];
      if (status === 429) response.setHeader('Retry-After', '60');
      return send(status, { error: message });
    } catch (error) {
      if (error instanceof AuthError) return send(error.status, { error: error.message });
      return send(503, { error: 'Messaging service unavailable.' });
    }
  };
}

export default createMessagesHandler();
