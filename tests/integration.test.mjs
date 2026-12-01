import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { TokenVerifier } from 'livekit-server-sdk';
import { createSqliteRoomStore } from '../rooms.mjs';
import { createVoiceBridge } from '../server.mjs';

const liveKitUrl = 'wss://livekit.invalid';
const liveKitApiKey = 'voicebridge-test-key';
const liveKitApiSecret = 'voicebridge-test-secret-for-local-tests-only';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApp(t, options = {}) {
  const translations = [];
  const rooms = [];
  const endedRooms = [];
  const removedMembers = [];
  let now = Date.now();
  const roomStore = createSqliteRoomStore(':memory:', { now: () => now });
  t.after(() => roomStore.close?.());
  const translator = await listen(t, createServer(async (req, res) => {
    assert.equal(req.url, '/translate');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    translations.push(body);
    res.setHeader('Content-Type', 'application/json');
    if (body.text === 'engine-error') {
      res.writeHead(503);
      res.end(JSON.stringify({ error: 'private upstream diagnostics' }));
    } else {
      res.end(JSON.stringify({ translation: `[${body.to}] ${body.text}` }));
    }
  }));
  const roomService = {
    async createRoom(options) {
      rooms.push(options);
      return { name: options.name, numParticipants: 0 };
    },
    async deleteRoom(room) {
      endedRooms.push(room);
    },
    async removeParticipant(room, identity) {
      removedMembers.push({ room, identity });
    },
  };
  const app = createVoiceBridge({
    translator, liveKitUrl, liveKitApiKey, liveKitApiSecret, roomService, roomStore, ...options,
  });
  const base = await listen(t, app);
  const post = (path, body, origin = base) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  });
  return {
    base, post, translations, rooms, endedRooms, removedMembers,
    advanceTime: milliseconds => { now += milliseconds; },
  };
}

async function createRoom(post) {
  const response = await post('/api/rooms', { action: 'create', name: 'Test host', language: 'en' });
  assert.equal(response.status, 200);
  return response.json();
}

test('HTTP configuration and health routes support the browser client', async t => {
  const { base, post } = await startApp(t, { legacyTextTranslation: false });
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const config = await fetch(`${base}/api/config`);
  assert.equal(config.status, 200);
  const { languages } = await config.json();
  assert.ok(languages.some(language => language.code === 'en' && language.speechLocale.startsWith('en')));
  assert.ok(languages.some(language => language.code === 'es' && language.speechLocale.startsWith('es')));
  assert.equal((await post('/api/translate', {})).status, 404);
});

test('translation endpoint forwards supported directions and bounds unsafe input', async t => {
  const { post, translations } = await startApp(t, { legacyTextTranslation: true });
  const examples = [
    { text: 'Good morning.', from: 'en', to: 'es' },
    { text: 'Buenos días.', from: 'es', to: 'en' },
  ];
  for (const sample of examples) {
    const response = await post('/api/translate', sample);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { translation: `[${sample.to}] ${sample.text}` });
  }
  assert.deepEqual(translations, examples);

  assert.equal((await post('/api/translate', examples[0], 'https://foreign.invalid')).status, 403);
  assert.equal((await post('/api/translate', { ...examples[0], to: 'unknown' })).status, 400);
  assert.equal((await post('/api/translate', { ...examples[0], text: 'a'.repeat(10000) })).status, 413);
  assert.deepEqual(translations, examples, 'invalid requests must not reach the translator');

  const unavailable = await post('/api/translate', { ...examples[0], text: 'engine-error' });
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(await unavailable.text(), /private upstream diagnostics/);
});

test('LiveKit tokens require a room session, remain reconnectable and enforce voice-only access', async t => {
  const { post, rooms } = await startApp(t);
  const { room, session } = await createRoom(post);
  assert.equal((await post('/api/token', { room }, 'https://foreign.invalid')).status, 403);
  assert.equal((await post('/api/token', { room: 'invalid' })).status, 400);
  assert.equal((await post('/api/token', { room, session: randomBytes(32).toString('base64url') })).status, 403);
  const other = await createRoom(post);
  assert.equal((await post('/api/token', { room, session: other.session })).status, 403);
  const provisioned = rooms.length;
  assert.equal(provisioned, 2, 'only room creation may provision the corresponding LiveKit room');

  const verifier = new TokenVerifier(liveKitApiKey, liveKitApiSecret);
  const identities = new Set();
  for (let i = 0; i < 2; i++) {
    const response = await post('/api/token', { room, session });
    assert.equal(response.status, 200);
    const { url, token } = await response.json();
    assert.equal(url, liveKitUrl);
    const claims = await verifier.verify(token);
    identities.add(claims.sub);
    assert.ok(claims.sub);
    assert.ok(claims.exp > Date.now() / 1000 && claims.exp - Date.now() / 1000 <= 45);
    assert.equal(claims.video.room, `vb_${room}`);
    assert.equal(claims.video.roomJoin, true);
    assert.equal(claims.video.canPublish, true);
    assert.equal(claims.video.canSubscribe, true);
    assert.equal(claims.video.canPublishData, true);
    assert.deepEqual(claims.video.canPublishSources, ['microphone']);
    assert.ok(!claims.video.roomAdmin && !claims.video.roomCreate);
  }
  assert.equal(identities.size, 1);
  assert.equal(rooms.length, provisioned);
  assert.deepEqual(rooms[0], {
    name: `vb_${room}`, maxParticipants: 2, emptyTimeout: 330, departureTimeout: 330,
  });
});

test('guest admission is atomic and leaving revokes the prior application session', async t => {
  const { post, removedMembers } = await startApp(t);
  const host = await createRoom(post);
  const join = name => post('/api/rooms', { action: 'join', invite: host.invite, name, language: 'es' });
  const responses = await Promise.all([join('Guest one'), join('Guest two')]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const guest = await responses.find(response => response.status === 200).json();
  assert.equal(guest.room, host.room);
  assert.equal(guest.role, 'guest');
  assert.notEqual(guest.session, host.session);
  const verifier = new TokenVerifier(liveKitApiKey, liveKitApiSecret);
  const oldToken = await post('/api/token', { room: guest.room, session: guest.session });
  assert.equal(oldToken.status, 200);
  const oldIdentity = (await verifier.verify((await oldToken.json()).token)).sub;

  const control = action => post('/api/rooms', { action, room: guest.room, session: guest.session });
  assert.equal((await control('end')).status, 403);
  assert.equal((await control('heartbeat')).status, 200);
  assert.deepEqual(await (await control('leave')).json(), { status: 'left' });
  assert.deepEqual(await (await control('leave')).json(), { status: 'left' });
  assert.equal((await control('heartbeat')).status, 403);
  assert.equal((await post('/api/token', { room: guest.room, session: guest.session })).status, 403);
  assert.ok(removedMembers.some(member => member.identity === oldIdentity));

  const secondJoin = await join('Replacement guest');
  assert.equal(secondJoin.status, 410);
  assert.equal((await post('/api/rooms', { action: 'check', invite: host.invite })).status, 410);
});

test('host ending the room closes its invite and invalidates previously admitted sessions', async t => {
  const { post, endedRooms } = await startApp(t);
  const host = await createRoom(post);
  const join = () => post('/api/rooms', { action: 'join', invite: host.invite, name: 'Guest', language: 'es' });
  const admitted = await join();
  assert.equal(admitted.status, 200);
  const guest = await admitted.json();
  const end = await post('/api/rooms', { action: 'end', room: host.room, session: host.session });
  assert.equal(end.status, 200);
  assert.deepEqual(await end.json(), { status: 'ended' });
  assert.ok(endedRooms.length > 0);
  assert.equal((await join()).status, 410);
  for (const member of [host, guest]) {
    const { room, session } = member;
    assert.equal((await post('/api/token', { room, session })).status, 410);
    assert.equal((await post('/api/rooms', { action: 'heartbeat', room, session })).status, 410);
  }
});

test('an expired invite refuses new joins as the host keeps their room open', async t => {
  const { post, advanceTime } = await startApp(t);
  const host = await createRoom(post);
  const expiry = Number(host.inviteExpiresAt) || Date.parse(host.inviteExpiresAt);
  const ttl = expiry - Date.now();
  assert.ok(ttl > 60000 && ttl <= 3600000);
  const steps = Math.ceil((ttl + 1500) / 60000);
  for (let i = 0; i < steps; i++) {
    advanceTime(60000);
    const response = await post('/api/rooms', { action: 'heartbeat', room: host.room, session: host.session });
    assert.equal(response.status, 200);
  }
  const expired = await post('/api/rooms', { action: 'join', invite: host.invite, name: 'Guest', language: 'es' });
  assert.equal(expired.status, 410);
});

test('admitted participants can mint fresh media tokens within the five-minute window', async t => {
  const { post, advanceTime } = await startApp(t);
  const host = await createRoom(post);
  const joined = await post('/api/rooms', { action: 'join', invite: host.invite, language: 'es' });
  assert.equal(joined.status, 200);
  const guest = await joined.json();
  advanceTime(299_000);
  for (const { room, session } of [host, guest]) {
    assert.equal((await post('/api/token', { room, session })).status, 200);
  }
  advanceTime(1_001);
  assert.equal((await post('/api/token', { room: guest.room, session: guest.session })).status, 410);
});

test('speech worker authorization is room-scoped and rejects a revoked guest', async t => {
  const speechTokenSecret = 'voicebridge-speech-secret-for-local-tests-only';
  const { base, post } = await startApp(t, { speechWsUrl: 'wss://speech.invalid/speech', speechTokenSecret });
  const host = await createRoom(post);
  const guestResponse = await post('/api/rooms', {
    action: 'join', invite: host.invite, name: 'Speech guest', language: 'es',
  });
  assert.equal(guestResponse.status, 200);
  const guest = await guestResponse.json();
  const admitted = await post('/api/token', { room: guest.room, session: guest.session });
  assert.equal(admitted.status, 200);
  const { token, speech } = await admitted.json();
  assert.equal(speech.url, 'wss://speech.invalid/speech');
  const identity = (await new TokenVerifier(liveKitApiKey, liveKitApiSecret).verify(token)).sub;
  const claims = JSON.parse(Buffer.from(speech.token.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(claims.room, host.room);
  assert.equal(claims.sub, identity);
  assert.equal(claims.aud, 'voicebridge-speech');
  assert.ok(claims.exp > claims.iat && claims.exp - claims.iat <= 300);

  const authorize = (room, key) => fetch(`${base}/api/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ room, member: identity }),
  });
  assert.equal((await authorize(host.room, 'invalid-worker-key')).status, 403);
  assert.equal((await authorize(host.room, speechTokenSecret)).status, 200);
  const other = await createRoom(post);
  assert.equal((await authorize(other.room, speechTokenSecret)).status, 403);

  const leave = await post('/api/rooms', { action: 'leave', room: guest.room, session: guest.session });
  assert.equal(leave.status, 200);
  assert.equal((await authorize(host.room, speechTokenSecret)).status, 403);
});

test('Azure utterance endpoint authenticates room membership and reserves quota before calling the provider', async t => {
  const calls = [];
  let outcome = 'ok';
  let releases = 0;
  const { post } = await startApp(t, {
    azureSpeech: {
      async recognize(pcm, from, to) {
        calls.push([pcm.length, from, to]);
        return from === 'en'
          ? { source: 'en', text: 'Hello.', translation: 'Hola.' }
          : { source: 'es', text: 'Hola.', translation: 'Hello.' };
      },
      async synthesize() { return { pcm: Buffer.alloc(10000) }; },
    },
    speechBudget: {
      async run(_id, seconds) {
        if (seconds) {
          assert.equal(seconds, 2);
          return outcome;
        }
        releases++;
        return 'ok';
      },
    },
  });
  const { room, session } = await createRoom(post);
  const audio = Buffer.alloc(3200).toString('base64');
  const input = { room, session, audio, from: 'en', to: 'es', voice: 'es-ES-ElviraNeural' };
  assert.equal((await post('/api/azure', input, 'https://foreign.invalid')).status, 403);
  assert.equal((await post('/api/azure', { ...input, session: randomBytes(32).toString('base64url') })).status, 403);
  assert.equal((await post('/api/azure', { ...input, voice: 'en-US-GuyNeural' })).status, 400);
  assert.equal((await post('/api/azure', { ...input, audio: 'a'.repeat(222000) })).status, 413);
  assert.equal((await post('/api/azure', { ...input, audio: gzipSync(Buffer.alloc(160001)).toString('base64'), encoding: 'gzip' })).status, 400);
  outcome = 'busy';
  assert.equal((await post('/api/azure', input)).status, 429);
  outcome = 'quota';
  assert.equal((await post('/api/azure', input)).status, 429);
  assert.equal(calls.length, 0);

  outcome = 'ok';
  for (const utterance of [input, { ...input, from: 'auto', to: 'en', voice: 'en-US-GuyNeural', audio: gzipSync(Buffer.alloc(3200)).toString('base64'), encoding: 'gzip' }]) {
    const response = await post('/api/azure', utterance);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /ndjson/);
    const events = (await response.text()).trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.map(event => event.type), ['recognized', 'translated', 'audio', 'audio']);
    assert.equal(events[1].translation, utterance.to === 'en' ? 'Hello.' : 'Hola.');
    assert.equal(Buffer.from(events[2].pcm, 'base64').length, 8192);
  }
  assert.equal(releases, 2);
  assert.equal((await post('/api/rooms', { action: 'end', room, session })).status, 200);
  assert.equal((await post('/api/azure', input)).status, 410);
  assert.equal(calls.length, 2);
});

test('Azure streams first PCM before synthesis completes and releases the slot on disconnect', { timeout: 5000 }, async t => {
  let reserved = false;
  let synthesisCancelled = false;
  let released;
  const release = new Promise(resolve => { released = resolve; });
  const { base, post } = await startApp(t, {
    azureSpeech: {
      async recognize() { return { source: 'en', text: 'Hello', translation: 'Hola' }; },
      async synthesize(_text, _to, _voice, audio, signal) {
        audio(Buffer.alloc(2048, 1));
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        synthesisCancelled = true;
        return {};
      },
    },
    speechBudget: {
      async run(_id, seconds) {
        if (!seconds) {
          reserved = false;
          released();
          return 'ok';
        }
        if (reserved) return 'busy';
        reserved = true;
        return 'ok';
      },
    },
  });
  const { room, session } = await createRoom(post);
  const guest = await createRoom(post);
  const input = { room, session, from: 'en', to: 'es', audio: Buffer.alloc(3200).toString('base64') };
  const controller = new AbortController();
  t.after(() => controller.abort());
  const response = await fetch(base + '/api/azure', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    signal: controller.signal,
    body: JSON.stringify(input),
  });
  const reader = response.body.getReader();
  let output = '';
  while (!output.includes('"type":"audio"')) {
    const { done, value } = await reader.read();
    assert.equal(done, false);
    output += Buffer.from(value).toString();
  }
  assert.equal(synthesisCancelled, false);
  assert.equal((await post('/api/azure', { ...input, room: guest.room, session: guest.session })).status, 429);
  controller.abort();
  await release;
  assert.equal(synthesisCancelled, true);
  assert.equal(reserved, false);
});
