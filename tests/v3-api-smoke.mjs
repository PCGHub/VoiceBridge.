import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { RoomServiceClient, TokenVerifier } from 'livekit-server-sdk';
import { app, assignPun, newAccount, provider, read } from './v3-local-client.mjs';
import { localToken } from './v3-local-token.mjs';

const accounts = [
  await newAccount('alice'),
  await newAccount('bob'),
  await newAccount('outside'),
];

test('permanent PUN allocation is atomic and isolates first-party and OAuth reads', async () => {
  const [alice, bob] = accounts;
  const results = await Promise.all(Array.from({ length: 5 }, () => assignPun(alice)));
  assert.equal(new Set(results).size, 1);
  alice.pun = results[0];
  bob.pun = await assignPun(bob);
  assert.notEqual(alice.pun, bob.pun);
  accounts[2].pun = await assignPun(accounts[2]);

  const newSession = await read(await provider('/auth/v1/token?grant_type=password', {
    body: { email: alice.email, password: alice.password },
  }), 200, 'a fresh real provider session');
  assert.equal(await assignPun({ token: newSession.access_token }), alice.pun);
  const rows = await read(await provider('/rest/v1/v3_identities?select=pun', { token: alice.token }), 200);
  assert.deepEqual(rows, [{ pun: alice.pun }]);

  const claims = JSON.parse(Buffer.from(alice.token.split('.')[1], 'base64url'));
  const thirdParty = localToken({ ...claims, client_id: randomUUID() });
  assert.equal((await app('/api/messages', { token: thirdParty })).status, 401);
  assert.equal((await app('/api/direct-calls', { token: thirdParty })).status, 401);
  assert.equal((await app('/api/identity', { method: 'POST', token: thirdParty })).status, 401);
  assert.deepEqual(await read(await provider('/rest/v1/v3_identities?select=pun', {
    token: thirdParty,
  }), 200), []);
});

test('real Auth and durable messaging enforce participant privacy and idempotency', async () => {
  const [alice, bob, outsider] = accounts;
  const key = randomUUID();
  const body = { pun: '+234' + bob.pun, body: 'A private local integration message.', idempotencyKey: key };
  const send = (data = body) => app('/api/messages', { token: alice.token, body: data });
  const results = await Promise.all([send(), send(), send()]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 200, 201]);
  const records = await Promise.all(results.map(result => result.json()));
  const id = records[0].message.id;
  assert.ok(records.every(result => result.message.id === id));
  assert.equal((await send({ ...body, body: 'Another body with the same key.' })).status, 409);
  assert.equal((await app('/api/messages')).status, 401);

  for (const account of [alice, bob, outsider]) {
    const history = await read(await app('/api/messages', { token: account.token }), 200);
    const policyRows = await read(await provider('/rest/v1/v3_messages?select=id', { token: account.token }), 200);
    assert.equal(history.messages.some(message => message.id === id), account !== outsider);
    assert.equal(policyRows.some(message => message.id === id), account !== outsider);
  }
  assert.equal((await provider('/rest/v1/v3_messages', {
    token: alice.token, body: { sender_id: alice.id, recipient_id: bob.id, body: 'No direct writes' },
  })).status, 403);
});

test('direct PUN calls serialize admission, protect media, and terminate the actual SFU room', async () => {
  const [alice, bob, outsider] = accounts;
  const dial = account => app('/api/direct-calls', {
    token: account.token, body: { action: 'dial', pun: '+1' + bob.pun },
  });
  const responses = await Promise.all([dial(alice), dial(outsider)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  const caller = responses[0].status === 201 ? alice : outsider;
  const other = caller === alice ? outsider : alice;
  const { call } = await read(responses.find(response => response.status === 201), 201);
  const media = account => app('/api/direct-media', { token: account.token, body: { id: call.id } });
  const action = (account, actionName) => app('/api/direct-calls', {
    token: account.token, body: { action: actionName, id: call.id },
  });
  assert.equal((await media(caller)).status, 403, 'reject media before the recipient accepts');
  assert.equal((await action(caller, 'accept')).status, 409, 'caller cannot accept an incoming call');
  assert.equal((await action(other, 'accept')).status, 404, 'unrelated account cannot act on a call');
  const listCall = async () => (await read(await app('/api/direct-calls', { token: caller.token }), 200))
    .calls.find(record => record.id === call.id);
  assert.equal((await action(other, 'ring_ack')).status, 404);
  assert.equal((await action(caller, 'ring_ack')).status, 409);
  const beforeAck = await listCall();
  const acknowledged = await read(await action(bob, 'ring_ack'), 200, 'recipient ringing acknowledgment');
  assert.equal(beforeAck.ringing_ack_at, null);
  const stamp = acknowledged.call.ringing_ack_at;
  assert.ok(Date.parse(stamp));
  const stored = execFileSync('docker', ['exec', process.env.V3_TEST_POSTGRES, 'psql',
    '-U', 'postgres', '-Atc', `select extract(epoch from ringing_ack_at) from public.v3_calls where id = '${call.id}'`],
  { encoding: 'utf8' }).trim();
  assert.equal(Math.floor(Number(stored) * 1000), Date.parse(stamp));
  assert.equal((await read(await action(bob, 'ring_ack'), 200)).call.ringing_ack_at, stamp);
  assert.equal((await listCall()).ringing_ack_at, stamp);
  assert.equal((await action(bob, 'accept')).status, 200);
  assert.equal((await media(other)).status, 403);
  const accepted = await read(await media(caller), 200);
  const verifier = new TokenVerifier(process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET);
  const claims = await verifier.verify(accepted.token);
  assert.equal(claims.sub, caller.id);
  assert.equal(claims.video.roomJoin, true);
  assert.deepEqual(claims.video.canPublishSources, ['microphone']);
  assert.equal(claims.video.canPublishData, false);
  assert.equal((await media(bob)).status, 200);
  const livekit = new RoomServiceClient(process.env.LIVEKIT_URL.replace(/^ws/, 'http'),
    process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET);
  assert.equal((await livekit.listRooms([claims.video.room]))[0].maxParticipants, 2);
  assert.equal((await action(bob, 'end')).status, 200);
  assert.equal((await livekit.listRooms([claims.video.room])).length, 0);
  assert.equal((await media(caller)).status, 403);
  assert.equal((await action(bob, 'ring_ack')).status, 409);
  const otherCalls = await read(await app('/api/direct-calls', { token: other.token }), 200);
  assert.ok(otherCalls.calls.every(record => record.id !== call.id));
});

test('verification uses trusted issuance, private delivery, atomic consumption and expiry', async () => {
  const [alice, bob] = accounts;
  const issuer = process.env.INTERNAL_VERIFICATION_ISSUER_TOKEN;
  assert.ok(issuer);
  const issue = (purpose, token = issuer, account = alice) => app('/api/verification', {
    token, body: { action: 'issue', userId: account.id, purpose },
  });
  const inbox = account => app('/api/verification', { token: account.token });
  assert.equal((await issue('test-signin', alice.token)).status, 403);
  const { id } = await read(await issue('test-signin'), 201);
  const own = await read(await inbox(alice), 200);
  const { code } = own.challenges.find(challenge => challenge.id === id);
  assert.match(code, /^\d{6}$/);
  assert.deepEqual((await read(await inbox(bob), 200)).challenges, []);
  const consume = (challengeId, purpose, challengeCode, account = alice) => app('/api/verification', {
    token: issuer, body: { action: 'consume', id: challengeId, userId: account.id, purpose, code: challengeCode },
  });
  const responses = await Promise.all([
    consume(id, 'test-signin', code),
    consume(id, 'test-signin', code),
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 400]);

  assert.equal((await issue('test-expiry')).status, 429, 'resend cooldown covers different purposes');
  const { id: expiredId } = await read(await issue('test-expiry', issuer, bob), 201);
  const { code: expiredCode } = (await read(await inbox(bob), 200)).challenges.find(c => c.id === expiredId);
  assert.match(expiredId, /^[\da-f-]{36}$/);
  execFileSync('docker', ['exec', process.env.V3_TEST_POSTGRES, 'psql', '-U', 'postgres',
    '-v', 'ON_ERROR_STOP=1', '-c', "UPDATE public.v3_verification_challenges "
    + "SET issued_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' "
    + `WHERE id = '${expiredId}'`], { stdio: 'ignore' });
  assert.equal((await consume(expiredId, 'test-expiry', expiredCode, bob)).status, 400);
  assert.deepEqual((await read(await inbox(bob), 200)).challenges, []);
});
