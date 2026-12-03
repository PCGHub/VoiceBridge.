import test from 'node:test';
import assert from 'node:assert/strict';
import {authorizeMultilingualSession} from '../identity/multilingual-session.mjs';
import {issueMultilingualCredentials} from '../identity/multilingual-credentials.mjs';
const user={id:'a',email_confirmed_at:'2026-12-03'};
const call={id:'12345678-1234-1234-1234-123456789abc',caller_id:'a',recipient_id:'b',mode:'multilingual',state:'accepted'};
test('accepted multilingual participant receives scoped authorization',()=>assert.equal(authorizeMultilingualSession(call,user,0).expiresAt,60000));
test('rejects outsiders, anonymous accounts, normal and closed calls',()=>{
 for(const [c,u] of [[call,{...user,id:'c'}],[call,{...user,is_anonymous:true}],[{...call,mode:'normal'},user],[{...call,state:'ended'},user]])assert.throws(()=>authorizeMultilingualSession(c,u));
});
test('rejects excessive credential lifetime',async()=>assert.rejects(issueMultilingualCredentials({call,user,now:0,provider:{issue:async()=>({token:'test',expiresAt:60001})}})));
test('accepts bounded credential lifetime',async()=>assert.equal((await issueMultilingualCredentials({call,user,now:0,provider:{issue:async()=>({token:'test',expiresAt:30000})}})).token,'test'));

import { once } from 'node:events';
import { createVoiceBridge } from '../server.mjs';
import { createDirectSpeechTransport } from '../public/v3/speech-transport.js';
import { createSqliteRoomStore } from '../rooms.mjs';
import { AuthError } from '../identity/auth.mjs';

async function directApp(t, options = {}) {
  const store = createSqliteRoomStore(':memory:');
  let calls = 0;
  const charges = [];
  const state = { ...call };
  const server = createVoiceBridge({
    liveKitUrl: 'wss://preview.invalid',
    liveKitApiKey: 'local-only',
    liveKitApiSecret: 'local-test-key-never-used-for-hosting',
    roomService: {},
    roomStore: store,
    directSpeechEnabled: true,
    directSpeechRecheckMs: 20,
    verifyDirectSpeechUser: async token => {
      if (token === 'participant') return user;
      if (token === 'outsider') return { ...user, id: 'outsider' };
      throw new AuthError();
    },
    runDirectSpeechCall: async (actor, id) => {
      if (id !== call.id || ![state.caller_id, state.recipient_id].includes(actor)) return { code: 'unavailable' };
      return state.state === 'accepted' ? { code: 'ok', call: { ...state } } : { code: 'closed' };
    },
    speechBudget: { async run(_id, amount) { charges.push(amount); return 'ok'; } },
    azureSpeech: {
      async recognize(_pcm, from, to, partial) {
        calls += 1;
        partial('Hello');
        return { source: from, text: 'Hello', translation: to === 'es' ? 'Hola' : '' };
      },
      async synthesize(_text, _to, _voice, onAudio) {
        onAudio(Buffer.alloc(200, 1));
        return {};
      },
    },
    ...options,
  });
  t.after(async () => {
    const closed = once(server, 'close');
    server.closeAllConnections();
    server.close();
    await closed;
    store.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    state, charges, calls: () => calls,
    async request({ token = 'participant', input = {}, requestOrigin = origin } = {}) {
      return fetch(origin + '/api/direct-azure', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', Origin: requestOrigin,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          id: call.id, from: 'en', to: 'es', audio: Buffer.alloc(6400).toString('base64'), ...input,
        }),
      });
    },
  };
}

async function events(response) {
  assert.equal(response.status, 200);
  return (await response.text()).trim().split('\n').map(line => JSON.parse(line));
}

test('direct Azure requires same-origin, verified actor, active membership and multilingual mode before quota', async t => {
  const app = await directApp(t);
  for (const [input, status] of [
    [{ requestOrigin: 'https://foreign.invalid' }, 403],
    [{ token: null }, 401],
    [{ token: 'invalid' }, 401],
    [{ token: 'outsider' }, 403],
    [{ input: { id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' } }, 403],
  ]) {
    const response = await app.request(input);
    assert.equal(response.status, status);
    await response.body.cancel();
  }
  app.state.mode = 'normal';
  const normal = await app.request();
  assert.equal(normal.status, 403);
  await normal.body.cancel();
  assert.equal(app.calls(), 0);
  assert.deepEqual(app.charges, []);
});

test('direct Azure streams a translated caption and PCM and accounts for quota', async t => {
  const app = await directApp(t);
  const result = await events(await app.request());
  assert.deepEqual(result.map(event => event.type), ['partial', 'recognized', 'translated', 'audio']);
  assert.equal(result[2].translation, 'Hola');
  assert.equal(Buffer.from(result[3].pcm, 'base64').length, 200);
  assert.equal(app.calls(), 1);
  assert.deepEqual(app.charges, [2, 0]);
});

test('revoked direct call aborts active Azure synthesis and releases its quota slot', { timeout: 2500 }, async t => {
  let closeCall;
  let providerAborted = false;
  const app = await directApp(t, {
    azureSpeech: {
      async recognize() { return { source: 'en', text: 'Hello', translation: 'Hola' }; },
      async synthesize(_text, _language, _voice, _sendAudio, signal) {
        closeCall();
        return new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            providerAborted = true;
            reject(new Error('Provider stopped'));
          }, { once: true });
        });
      },
    },
  });
  closeCall = () => { app.state.state = 'ended'; };
  const result = await events(await app.request());
  assert.deepEqual(result.map(item => item.type), ['recognized', 'translated', 'error']);
  assert.equal(result[2].code, 'call-unavailable');
  assert.equal(providerAborted, true);
  assert.deepEqual(app.charges, [2, 0]);
  const ended = await app.request();
  assert.equal(ended.status, 403);
  await ended.body.cancel();
});

test('direct Azure stays disabled without the feature flag', async t => {
  const app = await directApp(t, { directSpeechEnabled: false });
  const response = await app.request();
  assert.equal(response.status, 503);
  await response.body.cancel();
  assert.deepEqual(app.charges, []);
});

test('browser transport sends PCM only to its active direct call', async () => {
  const requests = [];
  let active = true;
  const send = createDirectSpeechTransport({
    callId: call.id, getToken: () => 'session-secret', isActive: () => active,
    async fetcher(path, options) { requests.push({ path, options }); return new Response('OK'); },
  });
  const options = {
    body: JSON.stringify({ id: 'untrusted', from: 'en', to: 'es', audio: 'AA==', encoding: 'pcm', room: 'ignored' }),
  };
  await send('https://foreign.invalid', options);
  assert.equal(requests[0].path, '/api/direct-azure');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer session-secret');
  assert.equal(requests[0].options.redirect, 'error');
  assert.deepEqual(JSON.parse(requests[0].options.body), { id: call.id, from: 'en', to: 'es', audio: 'AA==', encoding: 'pcm' });
  active = false;
  await assert.rejects(send('/api/direct-azure', options), /Call unavailable/);
  assert.equal(requests.length, 1);
});

test('direct browser speech accepts only the active peer and listening language, and falls back on outage', async t => {
  const { EventEmitter } = await import('node:events');
  const { createDirectSpeech } = await import('../public/v3/speech-transport.js');
  const oldMediaStream = globalThis.MediaStream;
  globalThis.MediaStream = class {};
  t.after(() => { globalThis.MediaStream = oldMediaStream; });

  const remote = { identity: call.recipient_id };
  const outsider = { identity: 'outsider' };
  const room = new EventEmitter();
  room.state = 'connected';
  room.remoteParticipants = new Map([[remote.identity, remote]]);
  const outbound = [];
  room.localParticipant = {
    async publishData(data, options) { outbound.push([JSON.parse(new TextDecoder().decode(data)), options]); },
  };
  const node = () => ({ connect() {}, disconnect() {} });
  const playback = [];
  const context = new EventTarget();
  Object.assign(context, {
    destination: {},
    state: 'running',
    currentTime: 0,
    sampleRate: 16000,
    createMediaStreamSource: node,
    createScriptProcessor: node,
    createGain: () => ({ ...node(), gain: {} }),
    createBuffer(_channels, length, rate) {
      return { duration: length / rate, getChannelData: () => new Float32Array(length) };
    },
    createBufferSource() {
      return { ...node(), start(at) { playback.push(at); }, stop() {} };
    },
  });
  const captions = [];
  const original = [];
  const notices = [];
  const controller = await createDirectSpeech({
    room, context, track: {}, callId: call.id, memberId: user.id, peerId: remote.identity,
    getToken: () => 'fixture', isActive: () => true, settings: { from: 'en', listen: 'es' },
    onCaption: event => captions.push(event),
    onState() {},
    onUnavailable: message => notices.push(message),
    onOriginalAudio: enabled => original.push(enabled),
  });
  t.after(() => controller.close());

  const receive = (packet, participant = remote, topic = 'voicebridge-azure-v1') => {
    room.emit('dataReceived', new TextEncoder().encode(JSON.stringify(packet)), participant, 0, topic);
  };
  const preference = { type: 'preferences', from: 'en', listen: 'es', request: true };
  assert.equal(original.at(-1), true);
  receive(preference, outsider, 'voicebridge-v3-preferences');
  assert.equal(original.at(-1), true);
  receive(preference, remote, 'voicebridge-v3-preferences');
  assert.equal(original.at(-1), false);
  assert.deepEqual(outbound.at(-1)[1].destinationIdentities, [remote.identity]);

  const translated = {
    type: 'translated', id: call.id, from: 'en', to: 'es', text: 'Hello', translation: 'Hola',
  };
  const audio = { type: 'audio', id: call.id, to: 'es', pcm: 'AQE=' };
  receive(audio);
  receive(translated, outsider);
  receive({ ...translated, to: 'en' });
  assert.equal(captions.length, 0);
  assert.equal(playback.length, 0);

  receive(translated);
  receive(audio);
  assert.equal(captions.at(-1).speaker, remote.identity);
  assert.equal(captions.at(-1).translation, 'Hola');
  assert.equal(playback.length, 1);

  controller.setPlayback('original');
  receive(audio);
  assert.equal(playback.length, 1);
  assert.equal(original.at(-1), true);
  controller.setPlayback('both');
  receive(audio);
  assert.equal(playback.length, 2);
  assert.equal(original.at(-1), true);
  controller.setPlayback('translated');
  receive({ type: 'unavailable' });
  assert.equal(original.at(-1), true);
  assert.match(notices.at(-1), /Original voice is active/);

  controller.close();
  assert.equal(room.listenerCount('dataReceived'), 0);
  assert.equal(original.at(-1), true);
});
