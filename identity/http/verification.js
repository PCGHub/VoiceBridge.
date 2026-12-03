import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { AuthError, readBearer, verifiedUser } from '../auth.mjs';
import { createPrivateRpc, preparePrivateResponse, uuidPattern } from '../private-rpc.mjs';
import { readRequest } from '../read-request.mjs';
import { digestCode, generateCode } from '../verification-code.mjs';
import { openVerificationCode, sealVerificationCode } from '../verification-delivery.mjs';

const purposePattern = /^[a-z][a-z0-9-]{0,47}$/;
const issuerPattern = /^[A-Za-z0-9_.-]{32,256}$/;

function authorizedIssuer(candidate, issuer) {
  if (!candidate || !issuerPattern.test(candidate)) return false;
  const hash = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(candidate), hash(issuer));
}

export function createVerificationHandler({
  url = process.env.SUPABASE_URL,
  serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
  secret = process.env.INTERNAL_VERIFICATION_SECRET,
  issuerToken = process.env.INTERNAL_VERIFICATION_ISSUER_TOKEN,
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
    if (typeof secret !== 'string' || Buffer.byteLength(secret) < 32
      || typeof issuerToken !== 'string' || !issuerPattern.test(issuerToken) || issuerToken === secret) {
      return send(503, { error: 'Internal verification is unavailable.' });
    }

    const token = readBearer(request);
    try {
      if (request.method === 'GET') {
        if (!token) return send(401, { error: 'Sign in required.' });
        const user = await authenticate(token);
        const userId = user.id.toLowerCase();
        const records = await rpc('v3_verification_inbox', { p_user: userId });
        const challenges = records.map(({ id, purpose, sealedCode, expiresAt }) => ({
          id, purpose, expiresAt,
          code: openVerificationCode({ id, userId, purpose, secret }, sealedCode),
        }));
        return send(200, { challenges });
      }

      if (!authorizedIssuer(token, issuerToken)) return send(403, { error: 'Trusted issuer required.' });
      if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/json') {
        return send(415, { error: 'Use application/json.' });
      }
      let input;
      try {
        input = await readRequest(request, 2048);
      } catch (error) {
        return send(error.message === 'Request too large' ? 413 : 400, { error: 'Invalid request.' });
      }

      if (input.action === 'cleanup') {
        await rpc('v3_verification_cleanup');
        return send(200, { cleaned: true });
      }
      if (!['issue', 'consume'].includes(input.action) || typeof input.userId !== 'string'
        || !uuidPattern.test(input.userId) || typeof input.purpose !== 'string' || !purposePattern.test(input.purpose)) {
        return send(400, { error: 'Invalid verification request.' });
      }

      const userId = input.userId.toLowerCase();
      const purpose = input.purpose;
      if (input.action === 'issue') {
        const id = randomUUID();
        const context = { id, userId, purpose, secret, code: generateCode() };
        const result = await rpc('v3_verification_issue', {
          p_id: id, p_user: userId, p_purpose: purpose,
          p_digest: digestCode(context), p_sealed: sealVerificationCode(context),
        });
        if (result === 'issued') return send(201, { id });
        if (result === 'limited') {
          response.setHeader('Retry-After', '60');
          return send(429, { error: 'Please wait before requesting another code.' });
        }
        if (result === 'recipient_unavailable') return send(404, { error: 'Verification recipient unavailable.' });
        throw new Error('Unknown verification issuance result');
      }

      if (typeof input.id !== 'string' || !uuidPattern.test(input.id)
        || typeof input.code !== 'string' || !/^\d{6}$/.test(input.code)) {
        return send(400, { error: 'Invalid verification request.' });
      }
      const id = input.id.toLowerCase();
      const result = await rpc('v3_verification_consume', {
        p_id: id, p_user: userId, p_purpose: purpose,
        p_digest: digestCode({ id, userId, purpose, secret, code: input.code }),
      });
      if (result === 'consumed') return send(200, { verified: true });
      if (result === 'locked') return send(429, { verified: false, error: 'Verification attempts exhausted.' });
      if (['invalid', 'expired', 'replay', 'wrong'].includes(result)) {
        return send(400, { verified: false, error: 'Code unavailable or incorrect.' });
      }
      throw new Error('Unknown verification result');
    } catch (error) {
      if (error instanceof AuthError) return send(error.status, { error: error.message });
      return send(503, { error: 'Internal verification is unavailable.' });
    }
  };
}

export default createVerificationHandler();
