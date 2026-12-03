import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';

function loopback(value) {
  const url = new URL(value);
  assert.equal(url.protocol, 'http:');
  assert.equal(url.hostname, '127.0.0.1', 'V3 local tests write to disposable loopback services only');
  return url;
}

export const appUrl = loopback(process.env.V3_TEST_APP_URL);
export const supabaseUrl = loopback(process.env.SUPABASE_URL);
const anon = process.env.SUPABASE_ANON_KEY;
assert.ok(anon, 'Use tests/run-v3-local.sh to create the disposable integration services.');

function request(base, path, { method, token, body, headers = {} } = {}) {
  return fetch(new URL(path, base), {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(12000),
  });
}

export function provider(path, options) {
  return request(supabaseUrl, path, { ...options, headers: { apikey: anon, ...options?.headers } });
}

export function app(path, options) {
  return request(appUrl, path, { ...options, headers: { Origin: appUrl.origin, ...options?.headers } });
}

export async function read(response, status, label) {
  assert.equal(response.status, status, label);
  return response.json();
}

export async function newAccount(prefix) {
  const email = `${prefix}-${randomUUID()}@example.test`;
  const password = 'Vb-test-' + randomBytes(24).toString('hex');
  const { user, access_token } = await read(await provider('/auth/v1/signup', {
    token: anon,
    body: { email, password },
  }), 200, 'GoTrue verified fixture sign-up');
  assert.ok(user.email_confirmed_at && access_token);
  return { email, password, id: user.id, token: access_token };
}

export async function assignPun(account) {
  const { pun } = await read(await app('/api/identity', {
    method: 'POST', token: account.token,
  }), 200, 'assign a PUN to a verified account');
  assert.match(pun, /^[1-9]\d{9}$/);
  return pun;
}
