import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { TokenVerifier } from 'livekit-server-sdk';
import { createVoiceBridge } from '../server.mjs';

const liveKitUrl = 'wss://livekit.invalid';
const liveKitApiKey = 'voicebridge-test-key';
const liveKitApiSecret = 'voicebridge-test-secret-for-local-tests-only';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

async function startApp(t) {
  const translations = [];
  const rooms = [];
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
  };
  const app = createVoiceBridge({ translator, liveKitUrl, liveKitApiKey, liveKitApiSecret, roomService });
  const base = await listen(t, app);
  const post = (path, body, origin = base) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify(body),
  });
  return { base, post, translations, rooms };
}

test('HTTP configuration and health routes support the browser client', async t => {
  const { base } = await startApp(t);
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'ok' });
  const config = await fetch(`${base}/api/config`);
  assert.equal(config.status, 200);
  const { languages } = await config.json();
  assert.ok(languages.some(language => language.code === 'en' && language.speechLocale.startsWith('en')));
  assert.ok(languages.some(language => language.code === 'es' && language.speechLocale.startsWith('es')));
});

test('translation endpoint forwards supported directions and bounds unsafe input', async t => {
  const { post, translations } = await startApp(t);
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

test('LiveKit tokens are scoped to one invocation and enforce voice-only room access', async t => {
  const { post, rooms } = await startApp(t);
  const room = randomBytes(32).toString('base64url');
  assert.equal((await post('/api/token', { room }, 'https://foreign.invalid')).status, 403);
  assert.equal((await post('/api/token', { room: 'invalid' })).status, 400);
  assert.deepEqual(rooms, [], 'invalid requests must not reach LiveKit');

  const verifier = new TokenVerifier(liveKitApiKey, liveKitApiSecret);
  const identities = new Set();
  for (let i = 0; i < 2; i++) {
    const response = await post('/api/token', { room });
    assert.equal(response.status, 200);
    const { url, token } = await response.json();
    assert.equal(url, liveKitUrl);
    const claims = await verifier.verify(token);
    identities.add(claims.sub);
    assert.ok(claims.sub);
    assert.ok(claims.exp > Date.now() / 1000 && claims.exp - Date.now() / 1000 <= 900);
    assert.equal(claims.video.room, `vb_${room}`);
    assert.equal(claims.video.roomJoin, true);
    assert.equal(claims.video.canPublish, true);
    assert.equal(claims.video.canSubscribe, true);
    assert.equal(claims.video.canPublishData, true);
    assert.deepEqual(claims.video.canPublishSources, ['microphone']);
    assert.ok(!claims.video.roomAdmin && !claims.video.roomCreate);
  }
  assert.equal(identities.size, 2);
  assert.ok(rooms.length > 0);
  for (const options of rooms) {
    assert.deepEqual(options, {
      name: `vb_${room}`, maxParticipants: 2, emptyTimeout: 60, departureTimeout: 20,
    });
  }
});
