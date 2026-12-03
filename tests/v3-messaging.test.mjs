import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { createMessagesHandler } from '../identity/http/messages.js';
import { createVerificationHandler } from '../identity/http/verification.js';
import { AuthError } from '../identity/auth.mjs';
import { openVerificationCode, sealVerificationCode } from '../identity/verification-delivery.mjs';

const userA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const userB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const userC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const punA = '2000000001';
const punB = '2000000002';
const secret = 'test-only-digest-and-delivery-key-with-32-bytes';
const issuerToken = 'test-only-trusted-issuer-token-with-32-bytes';
const auth = async token => {
  const id = { first: userA, second: userB, third: userC }[token];
  if (!id) throw new AuthError();
  return { id };
};

async function call(handler, { token, method = 'GET', body, url = '/', headers = {} } = {}) {
  const request = {
    method, url, body, headers: {
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...headers,
    },
  };
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(text) { this.data = JSON.parse(text); },
  };
  await handler(request, response);
  return response;
}

test('message route binds the authenticated actor and preserves microseconds in pagination', async () => {
  const seen = [];
  const records = Array.from({ length: 101 }, () => ({
    id: randomUUID(), body: 'Hello', created_at: '2026-12-03T13:05:02.123456+00:00',
  }));
  const messages = createMessagesHandler({ authenticate: auth, rpc: async (...args) => {
    seen.push(args);
    return records;
  } });
  assert.equal((await call(messages)).statusCode, 401);
  assert.equal((await call(messages, { token: 'unknown' })).statusCode, 401);
  assert.equal((await call(messages, { token: 'first', url: '/api/messages?before=bad' })).statusCode, 400);
  const first = await call(messages, { token: 'first' });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['Cache-Control'], 'no-store');
  assert.equal(first.data.messages.length, 100);
  assert.ok(first.data.nextCursor);
  await call(messages, { token: 'second', url: '/api/messages?before=' + first.data.nextCursor });
  assert.deepEqual(seen, [
    ['v3_message_list', { p_user: userA }],
    ['v3_message_list', {
      p_user: userB, p_before_time: records[99].created_at, p_before_id: records[99].id,
    }],
  ]);
});

test('message handlers require valid JSON and a matching idempotency key', async () => {
  const seen = [];
  const messages = createMessagesHandler({ authenticate: auth, rpc: async (...args) => {
    seen.push(args);
    return { status: 'replayed', message: { id: randomUUID() } };
  } });
  const idempotencyKey = randomUUID();
  const request = {
    method: 'POST', token: 'first',
    body: { idempotencyKey, pun: '+1 2000000002', body: ' Hello ', sender_id: userC },
  };
  assert.equal((await call(messages, { ...request, headers: { 'content-type': 'text/plain' } })).statusCode, 415);
  assert.equal((await call(messages, { ...request, headers: { 'idempotency-key': randomUUID() } })).statusCode, 400);
  assert.equal((await call(messages, { ...request, body: { pun: punB, body: 'Hello' } })).statusCode, 400);
  assert.equal((await call(messages, request)).statusCode, 200);
  assert.deepEqual(seen, [['v3_message_send', { p_sender: userA, p_pun: punB, p_body: 'Hello', p_key: idempotencyKey }]]);
});

test('verification delivery ciphertext is authenticated and bound to account, purpose, and challenge', () => {
  const context = { id: randomUUID(), userId: userA, purpose: 'sign-in', secret, code: '000024' };
  const sealed = sealVerificationCode(context);
  assert.notEqual(sealed, sealVerificationCode(context));
  assert.equal(openVerificationCode(context, sealed), context.code);
  for (const change of [{ userId: userB }, { id: randomUUID() }, { purpose: 'reset' }, { secret: issuerToken }]) {
    assert.throws(() => openVerificationCode({ ...context, ...change }, sealed));
  }
  const altered = Buffer.from(sealed, 'base64url');
  altered[20] ^= 1;
  assert.throws(() => openVerificationCode(context, altered.toString('base64url')));
});

test('verification route requires a separate trusted issuer and fails closed when disabled', async () => {
  let storageCalls = 0;
  const rpc = async () => { storageCalls++; return []; };
  const verification = createVerificationHandler({ authenticate: auth, rpc, secret, issuerToken });
  const disabled = createVerificationHandler({ authenticate: auth, rpc, secret: '', issuerToken: '' });
  assert.equal((await call(disabled, { token: 'first' })).statusCode, 503);
  assert.equal((await call(verification)).statusCode, 401);
  assert.equal((await call(verification, { token: issuerToken })).statusCode, 401);
  assert.equal((await call(verification, {
    method: 'POST', token: 'first', body: { action: 'issue', purpose: 'sign-in', userId: userA },
  })).statusCode, 403);
  assert.equal(storageCalls, 0);
});

const docker = promisify(execFile);
const migrations = [
  '../identity/v3_identity_foundation.sql',
  '../identity/v3_messages.sql',
  '../supabase/migrations/202612030003_v3_message_verification.sql',
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function query(container, sql) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-XqAtv', 'ON_ERROR_STOP=1']);
    let out = '';
    let err = '';
    child.stdout.on('data', value => { out += value; });
    child.stderr.on('data', value => { err += value; });
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(out.trim()) : reject(new Error(err.trim())));
    child.stdin.end(sql);
  });
}

function literal(value) {
  return value === null ? 'null' : "'" + String(value).replaceAll("'", "''") + "'";
}

function sqlRpc(container) {
  const operationNames = new Set([
    'v3_message_send', 'v3_message_list', 'v3_verification_issue', 'v3_verification_inbox',
    'v3_verification_consume', 'v3_verification_cleanup',
  ]);
  return async (operation, args = {}) => {
    assert.ok(operationNames.has(operation));
    const sqlArgs = Object.entries(args).map(([key, value]) => {
      assert.match(key, /^p_[a-z_]+$/);
      return key + ' => ' + literal(value);
    }).join(', ');
    if (operation === 'v3_verification_cleanup') {
      await query(container, 'set role service_role; select public.v3_verification_cleanup();');
      return null;
    }
    const data = await query(container, `set role service_role; select to_jsonb(public.${operation}(${sqlArgs}));`);
    return data ? JSON.parse(data) : null;
  };
}

async function setupPostgres(t) {
  const name = 'voicebridge-messaging-test-' + randomUUID().slice(0, 8);
  await docker('docker', [
    'run', '--rm', '-d', '--name', name, '-e', 'POSTGRES_HOST_AUTH_METHOD=trust',
    'postgres:17-bookworm',
  ]);
  t.after(() => docker('docker', ['stop', name]));
  for (let attempt = 0; ; attempt++) {
    try {
      await docker('docker', ['exec', name, 'pg_isready', '-h', '127.0.0.1']);
      break;
    } catch (error) {
      if (attempt >= 30) throw error;
      await sleep(250);
    }
  }
  const sources = await Promise.all(migrations.map(file => readFile(new URL(file, import.meta.url), 'utf8')));
  await query(name, `
    create schema auth;
    create role anon; create role authenticated; create role service_role;
    create table auth.users(id uuid primary key);
    create function auth.uid() returns uuid language sql stable as 'select current_setting(''request.jwt.claim.sub'', true)::uuid';
    create function auth.jwt() returns jsonb language sql stable as 'select null::jsonb';
    grant usage on schema auth to authenticated;
    ${sources.join('\n')}
    insert into auth.users values ('${userA}'), ('${userB}'), ('${userC}');
    insert into public.v3_identities(user_id,pun) values
      ('${userA}','${punA}'), ('${userB}','${punB}'), ('${userC}','2000000003');
  `);
  return name;
}

test('PostgreSQL enforces message isolation, concurrent idempotency and rate limits, and single-use verification', {
  skip: process.env.VOICEBRIDGE_TEST_MESSAGING_POSTGRES !== '1'
    && 'Set VOICEBRIDGE_TEST_MESSAGING_POSTGRES=1 to use a temporary PostgreSQL container.',
  timeout: 90_000,
}, async t => {
  const container = await setupPostgres(t);
  const rpc = sqlRpc(container);
  const messages = createMessagesHandler({ authenticate: auth, rpc });
  const verification = createVerificationHandler({ authenticate: auth, rpc, secret, issuerToken });
  const postMessage = (token, pun, body, idempotencyKey = randomUUID()) => call(messages, {
    token, method: 'POST', body: { pun, body, idempotencyKey },
  });
  const verify = body => call(verification, { token: issuerToken, method: 'POST', body });

  const key = randomUUID();
  const duplicate = await Promise.all(Array.from({ length: 5 }, () => postMessage('first', punB, 'One delivery', key)));
  assert.equal(duplicate.filter(r => r.statusCode === 201).length, 1);
  assert.equal(duplicate.filter(r => r.statusCode === 200).length, 4);
  assert.equal(new Set(duplicate.map(r => r.data.message.id)).size, 1);
  assert.equal((await postMessage('first', punB, 'Different', key)).statusCode, 409);
  const burst = await Promise.all(Array.from({ length: 24 }, (_, i) => postMessage('first', punB, 'Message ' + i)));
  assert.equal(burst.filter(r => r.statusCode === 201).length, 19);
  assert.equal(burst.filter(r => r.statusCode === 429).length, 5);
  assert.equal((await postMessage('first', punB, 'One delivery', key)).statusCode, 200);
  assert.equal((await call(messages, { token: 'second' })).data.messages.length, 20);
  assert.deepEqual((await call(messages, { token: 'third' })).data.messages, []);
  assert.equal(await query(container, `set role authenticated; set request.jwt.claim.sub = '${userC}'; select count(*) from public.v3_messages;`), '0');
  await assert.rejects(query(container, 'set role anon; select count(*) from public.v3_messages;'), /permission denied/);
  await assert.rejects(query(container, `set role authenticated; select public.v3_message_list('${userA}');`), /permission denied/);
  await assert.rejects(query(container, "set role service_role; insert into public.v3_messages(body) values ('bypass');"), /permission denied/);

  const issue = { action: 'issue', userId: userA, purpose: 'sign-in' };
  const requests = await Promise.all(Array.from({ length: 5 }, () => verify(issue)));
  const created = requests.filter(r => r.statusCode === 201);
  assert.equal(created.length, 1);
  assert.equal(requests.filter(r => r.statusCode === 429).length, 4);
  const { id } = created[0].data;
  assert.deepEqual(Object.keys(created[0].data), ['id']);
  assert.deepEqual((await call(verification, { token: 'second' })).data.challenges, []);
  const inbox = await call(verification, { token: 'first' });
  assert.equal(inbox.statusCode, 200);
  const [{ code, expiresAt }] = inbox.data.challenges;
  assert.match(code, /^\d{6}$/);
  assert.ok(Date.parse(expiresAt) > Date.now());
  const digest = await query(container, `select code_digest from public.v3_verification_challenges where id = '${id}';`);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.notEqual(digest, createHash('sha256').update(code).digest('hex'));
  await assert.rejects(query(container, 'set role authenticated; select sealed_code from public.v3_verification_challenges;'), /permission denied/);
  await assert.rejects(query(container, `set role authenticated; select public.v3_verification_inbox('${userA}');`), /permission denied/);

  const consume = { ...issue, action: 'consume', id, code };
  assert.equal((await verify({ ...consume, purpose: 'recovery' })).statusCode, 400);
  assert.equal((await verify({ ...consume, userId: userB })).statusCode, 400);
  const races = await Promise.all(Array.from({ length: 6 }, () => verify(consume)));
  assert.equal(races.filter(r => r.statusCode === 200).length, 1);
  assert.equal(races.filter(r => r.statusCode === 400).length, 5);
  assert.deepEqual((await call(verification, { token: 'first' })).data.challenges, []);
  assert.equal(await query(container, `select event from public.v3_verification_audit where challenge_id = '${id}' order by id;`), 'issued\nconsumed\nreplay');

  const wrong = code === '000000' ? '000001' : '000000';
  await query(container, `update public.v3_verification_challenges set issued_at = issued_at - interval '2 minutes' where id = '${id}';`);
  const lockedId = (await verify(issue)).data.id;
  const lockedRequest = { ...consume, id: lockedId };
  const [{ code: validNewCode }] = (await call(verification, { token: 'first' })).data.challenges;
  const invalid = validNewCode === wrong ? code : wrong;
  for (let attempt = 1; attempt <= 5; attempt++) {
    assert.equal((await verify({ ...lockedRequest, code: invalid })).statusCode, attempt === 5 ? 429 : 400);
  }
  assert.equal((await verify({ ...lockedRequest, code: validNewCode })).statusCode, 429);
  assert.deepEqual((await call(verification, { token: 'first' })).data.challenges, []);

  const secondIssue = { ...issue, userId: userB };
  const expiredId = (await verify(secondIssue)).data.id;
  const expireRequest = { ...consume, id: expiredId, userId: userB };
  const [{ code: oldCode }] = (await call(verification, { token: 'second' })).data.challenges;
  await query(container, `update public.v3_verification_challenges set issued_at = issued_at - interval '2 days',
    expires_at = expires_at - interval '2 days' where id = '${expiredId}';`);
  assert.deepEqual((await call(verification, { token: 'second' })).data.challenges, []);
  assert.equal((await verify({ ...expireRequest, code: oldCode })).statusCode, 400);
  assert.equal(await query(container, `select event from public.v3_verification_audit where challenge_id = '${expiredId}' order by id;`), 'issued\nexpired');
  assert.equal((await verify({ action: 'cleanup' })).statusCode, 200);
  assert.equal(await query(container, `select count(*) from public.v3_verification_challenges where id = '${expiredId}';`), '0');
});
