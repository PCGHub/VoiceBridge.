import { verifiedUser, supabaseOrigin, supabaseServiceHeaders } from './auth.mjs';
import { generatePunCandidate, normalizePun } from './pun.mjs';

export class IdentityError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function createIdentityService({
  url = process.env.SUPABASE_URL,
  serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
  authKey = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || serviceKey,
  fetcher = fetch,
  candidate = generatePunCandidate,
} = {}) {
  const base = supabaseOrigin(url);
  const headers = { ...supabaseServiceHeaders(serviceKey), 'Content-Type': 'application/json' };

  async function rpc(name, input) {
    try {
      const response = await fetcher(new URL('/rest/v1/rpc/' + name, base), {
        method: 'POST',
        headers,
        body: JSON.stringify(input),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      return await response.json();
    } catch {
      throw new IdentityError(503, 'Identity storage unavailable.');
    }
  }

  async function requireIdentityUser(token) {
    return verifiedUser(token, { url: base.href, apiKey: authKey, fetcher });
  }

  return {
    async assign(token) {
      const { id } = await requireIdentityUser(token);
      for (let attempt = 0; attempt < 12; attempt++) {
        const pun = await rpc('v3_allocate_pun', { requester: id, candidate: candidate() });
        if (pun === null) continue;
        if (typeof pun !== 'string' || !/^[1-9][0-9]{9}$/.test(pun)) {
          throw new IdentityError(503, 'Identity storage unavailable.');
        }
        return { pun };
      }
      throw new IdentityError(503, 'Identity allocation temporarily unavailable.');
    },

    async lookup(token, value) {
      const { id } = await requireIdentityUser(token);
      const pun = normalizePun(value);
      if (!pun) throw new IdentityError(400, 'Enter a valid PCGH Universal Number.');
      const result = await rpc('v3_lookup_identity', { requester: id, number: pun });
      switch (result?.status) {
        case 'ok':
          if (result.pun === pun) return { pun };
          break;
        case 'forbidden': throw new IdentityError(403, 'Assign your own PUN first.');
        case 'unavailable': throw new IdentityError(404, 'Recipient unavailable.');
        case 'rate': throw new IdentityError(429, 'Too many lookups. Try again later.');
      }
      throw new IdentityError(503, 'Identity storage unavailable.');
    },
  };
}
