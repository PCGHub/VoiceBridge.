const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const compactJwt = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const maxTokenLength = 8192;

export class AuthError extends Error {
  constructor(status = 401, message = 'Sign in with a verified VoiceBridge account.') {
    super(message);
    this.status = status;
  }
}

export function readBearer(request) {
  const header = request.headers?.authorization;
  if (typeof header !== 'string' || header.length > maxTokenLength + 7) return null;
  return /^Bearer ([\w.-]+)$/i.exec(header)?.[1] ?? null;
}

export function supabaseOrigin(url) {
  if (!url) throw new AuthError(503, 'Account service unavailable.');
  let base;
  try {
    base = new URL(url);
  } catch {
    throw new AuthError(503, 'Account service unavailable.');
  }
  const local = base.protocol === 'http:'
    && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)
    && process.env.VERCEL !== '1';
  if ((base.protocol !== 'https:' && !local) || base.username || base.password
    || base.pathname !== '/' || base.search || base.hash) {
    throw new AuthError(503, 'Account service unavailable.');
  }
  return base;
}

function decodePayload(token) {
  if (typeof token !== 'string' || token.length > maxTokenLength || !compactJwt.test(token)) {
    throw new AuthError();
  }
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) throw new Error();
    return claims;
  } catch {
    throw new AuthError();
  }
}

export function supabaseServiceHeaders(key) {
  if (!key) throw new AuthError(503, 'Account service unavailable.');
  return {
    apikey: key,
    // Supabase's newer secret keys are API keys, not bearer JWTs.
    ...(!key.startsWith('sb_secret_') && { Authorization: `Bearer ${key}` }),
  };
}

export async function verifiedUser(token, {
  url = process.env.SUPABASE_URL,
  apiKey = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY,
  issuer = process.env.SUPABASE_AUTH_ISSUER,
  fetcher = fetch,
  now = Date.now,
} = {}) {
  const claims = decodePayload(token);
  const base = supabaseOrigin(url);
  const expectedIssuer = issuer || new URL('/auth/v1', base).href;
  const time = Math.floor(now() / 1000);
  const authenticatedAudience = claims.aud === 'authenticated'
    || (Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === 'authenticated');
  // These signed claims are never trusted until the configured Auth service accepts the same token.
  // Cheap rejections avoid upstream traffic for clearly ineligible or third-party credentials.
  if (claims.iss !== expectedIssuer || !authenticatedAudience || claims.role !== 'authenticated'
    || !uuid.test(claims.sub ?? '') || !uuid.test(claims.session_id ?? '')
    || claims.is_anonymous !== false || Object.hasOwn(claims, 'client_id')
    || !Number.isSafeInteger(claims.exp) || claims.exp <= time
    || (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > time))) {
    throw new AuthError();
  }
  if (!apiKey) throw new AuthError(503, 'Account service unavailable.');

  let response;
  try {
    response = await fetcher(new URL('/auth/v1/user', base), {
      headers: { apikey: apiKey, Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw new AuthError(503, 'Account service unavailable.');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new AuthError();
    throw new AuthError(503, 'Account service unavailable.');
  }
  let user;
  try {
    user = await response.json();
  } catch {
    throw new AuthError(503, 'Account service unavailable.');
  }
  if (user?.id !== claims.sub || user.is_anonymous !== false
    || !(user.email_confirmed_at || user.phone_confirmed_at)) {
    throw new AuthError();
  }
  return user;
}

function publicConfigError(code) {
  return Object.assign(new AuthError(503, 'Account service unavailable.'), { code });
}

export function publicAuthConfig({
  url = process.env.SUPABASE_URL,
  key = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY,
  serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY,
} = {}) {
  if (!url) throw publicConfigError('VOICEBRIDGE_AUTH_URL_MISSING');
  let base;
  try {
    base = supabaseOrigin(url);
  } catch {
    throw publicConfigError('VOICEBRIDGE_AUTH_URL_INVALID');
  }
  if (!key) throw publicConfigError('VOICEBRIDGE_AUTH_PUBLIC_KEY_MISSING');
  if (typeof key !== 'string' || key === serviceKey) throw publicConfigError('VOICEBRIDGE_AUTH_PUBLIC_KEY_INVALID');
  if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return { url: base.origin, key };
  try {
    const claims = decodePayload(key);
    if (claims.role === 'anon' && claims.iss === 'supabase') return { url: base.origin, key };
  } catch {}
  throw publicConfigError('VOICEBRIDGE_AUTH_PUBLIC_KEY_INVALID');
}
