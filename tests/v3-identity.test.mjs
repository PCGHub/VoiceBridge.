import assert from 'node:assert/strict';
import test from 'node:test';
import { createIdentityService } from '../identity/accounts.mjs';
import { AuthError, publicAuthConfig, readBearer, verifiedUser } from '../identity/auth.mjs';
import { generatePunCandidate, normalizePun } from '../identity/pun.mjs';

const url = 'https://identity.example';
const uid = '12345678-1234-1234-1234-123456789001';
const sessionId = '12345678-1234-1234-1234-123456789002';
const account = { id: uid, email_confirmed_at: '2026-12-03T00:00:00Z', is_anonymous: false };

function token(overrides = {}) {
  const json = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  return [
    json({ alg: 'HS256', typ: 'JWT' }),
    json({
      iss: url + '/auth/v1',
      sub: uid,
      aud: 'authenticated',
      role: 'authenticated',
      is_anonymous: false,
      session_id: sessionId,
      exp: Math.floor(Date.now() / 1000) + 300,
      ...overrides,
    }),
    'testing-signature',
  ].join('.');
}

test('geographic country-code aliases normalize deterministically to one internal PUN', () => {
  const pun = '8161622648';
  for (const value of [pun, '+2348161622648', '+18161622648', '+448161622648', '+918161622648',
      '+358 8161-622648', '+9988161622648']) {
    assert.equal(normalizePun(value), pun, value);
  }
  for (const invalid of ['+9998161622648', '+8008161622648', '+12345', '+018161622648',
      '0234567890', '8161622648 ext 2', '８１６１６２２６４８', '+2348161622648\n', '002348161622648']) {
    assert.equal(normalizePun(invalid), null, invalid);
  }
  assert.match(generatePunCandidate(), /^[1-9][0-9]{9}$/);
});

test('assignment retries a collision through the service-only RPC and returns the stored PUN', async () => {
  let stored;
  let attempts = 0;
  const svc = createIdentityService({
    url,
    authKey: 'publishable',
    serviceKey: 'service',
    candidate: () => '8161622648',
    fetcher: async (endpoint, options) => {
      assert.equal(options.redirect, 'error');
      if (endpoint.pathname === '/auth/v1/user') {
        assert.equal(options.headers.apikey, 'publishable');
        return Response.json(account);
      }
      assert.equal(endpoint.pathname, '/rest/v1/rpc/v3_allocate_pun');
      assert.equal(options.headers.Authorization, 'Bearer service');
      assert.deepEqual(JSON.parse(options.body), { requester: uid, candidate: '8161622648' });
      if (++attempts === 1) return Response.json(null);
      stored ??= '8161622648';
      return Response.json(stored);
    },
  });

  const first = await svc.assign(token());
  assert.deepEqual(await svc.assign(token()), first);
  assert.equal(attempts, 3);
});

test('recipient lookup normalizes aliases and returns only the matched PUN', async () => {
  const svc = createIdentityService({
    url,
    authKey: 'publishable',
    serviceKey: 'sb_secret_server',
    fetcher: async (endpoint, options) => {
      if (endpoint.pathname === '/auth/v1/user') return Response.json(account);
      assert.equal(endpoint.pathname, '/rest/v1/rpc/v3_lookup_identity');
      assert.equal(options.headers.apikey, 'sb_secret_server');
      assert.equal(options.headers.Authorization, undefined);
      assert.deepEqual(JSON.parse(options.body), { requester: uid, number: '8161622648' });
      return Response.json({ status: 'ok', pun: '8161622648', user_id: sessionId });
    },
  });
  assert.deepEqual(await svc.lookup(token(), '+2348161622648'), { pun: '8161622648' });
  await assert.rejects(svc.lookup(token(), '+123'), { status: 400 });
});

test('OAuth client tokens and claims for other audiences or issuers cannot access private app APIs', async () => {
  let queried = 0;
  const options = {
    url, apiKey: 'publishable',
    fetcher: async () => { queried++; return Response.json(account); },
  };
  for (const override of [
    { client_id: 'external-app' }, { client_id: null }, { iss: 'https://foreign.example/auth/v1' },
    { aud: 'external-app' }, { aud: ['external-app', 'authenticated'] }, { role: 'service_role' },
    { is_anonymous: true }, { session_id: null }, { exp: 0 }, { sub: 'untrusted' },
  ]) {
    await assert.rejects(verifiedUser(token(override), options), { status: 401 });
  }
  assert.equal(queried, 0);
  assert.deepEqual(await verifiedUser(token(), options), account);
  assert.equal(queried, 1);
});

test('provider verification rejects returned identity mismatch, unverified account and revoked session', async () => {
  const verifyWith = callback => verifiedUser(token(), { url, apiKey: 'public', fetcher: callback });
  await assert.rejects(verifyWith(async () => Response.json({ ...account, id: sessionId })), { status: 401 });
  await assert.rejects(verifyWith(async () => Response.json({ id: uid, is_anonymous: false })), { status: 401 });
  await assert.rejects(verifyWith(async () => new Response('', { status: 403 })), { status: 401 });
  await assert.rejects(verifyWith(async () => new Response('', { status: 502 })), { status: 503 });
  assert.equal(readBearer({ headers: { authorization: 'Bearer ' + token() } }).split('.').length, 3);
  assert.equal(readBearer({ headers: { authorization: 'Bearer first, Bearer second' } }), null);
});

test('public Auth configuration refuses every recognized server-key format', () => {
  assert.deepEqual(publicAuthConfig({ url, key: 'sb_publishable_browser' }), { url, key: 'sb_publishable_browser' });
  assert.throws(() => publicAuthConfig({ url, key: 'sb_secret_server' }), AuthError);
  assert.throws(() => publicAuthConfig({ url, key: token({ role: 'service_role', iss: 'supabase' }) }), AuthError);
  assert.throws(() => publicAuthConfig({ url, key: 'sb_publishable_browser', serviceKey: 'sb_publishable_browser' }), AuthError);
});
