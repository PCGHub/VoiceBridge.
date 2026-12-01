import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const base = process.env.VOICEBRIDGE_BASE_URL || 'http://127.0.0.1:3000';
const playwrightPath = process.env.PLAYWRIGHT_CORE_PATH;
const drivers = await import(playwrightPath ? pathToFileURL(playwrightPath) : 'playwright-core');
const engine = process.env.VOICEBRIDGE_BROWSER || 'chromium';
assert.ok(['chromium', 'firefox', 'webkit'].includes(engine));
const executablePath = process.env.VOICEBRIDGE_BROWSER_PATH || process.env.CHROMIUM_PATH;
const fixturePaths = [process.env.VOICEBRIDGE_EN_WAV, process.env.VOICEBRIDGE_ES_WAV];
assert.ok(fixturePaths.every(Boolean), 'Set VOICEBRIDGE_EN_WAV and VOICEBRIDGE_ES_WAV to separate spoken WAV fixtures.');
const fixtures = await Promise.all(fixturePaths.map(async path => (await readFile(path)).toString('base64')));
const browser = await drivers[engine].launch({
  ...(executablePath && { executablePath }),
  ...(engine === 'chromium' && {
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  }),
  ...(engine === 'firefox' && {
    firefoxUserPrefs: {
      'media.navigator.streams.fake': true,
      'media.navigator.permission.disabled': true,
      'media.autoplay.default': 0,
    },
  }),
});
const pages = [];
const errors = [];
let stage = 'opening browsers';

async function setUp(page, name) {
  pages.push([name, page]);
  page.on('pageerror', error => errors.push(`${name}: ${error.message}`));
  await page.addInitScript(encodedFixtures => {
    // Feed the app a controlled, real spoken waveform while retaining the complete
    // browser capture, LiveKit, server inference and playback paths downstream.
    const media = navigator.mediaDevices;
    const requestMic = media.getUserMedia.bind(media);
    let input;
    media.getUserMedia = async constraints => {
      const deviceStream = await requestMic(constraints);
      if (!constraints.audio || constraints.video) return deviceStream;
      const context = new AudioContext();
      await context.resume();
      const destination = context.createMediaStreamDestination();
      const buffers = await Promise.all(encodedFixtures.map(encoded => {
        const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
        return context.decodeAudioData(bytes.buffer);
      }));
      for (const track of deviceStream.getTracks()) track.stop();
      input = { context, destination, buffers };
      return destination.stream;
    };

    const peers = [];
    window.RTCPeerConnection = class extends window.RTCPeerConnection {
      constructor(...args) {
        super(...args);
        peers.push(this);
      }
    };
    const timestamp = () => performance.timeOrigin + performance.now();
    const playbacks = [];
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when = 0, ...args) {
      if (this.context !== input?.context && this.buffer) {
        const samples = this.buffer.getChannelData(0);
        if (samples.some(value => Math.abs(value) > 0.005)) {
          const time = timestamp() + Math.max(0, when - this.context.currentTime) * 1000;
          playbacks.push({ time, end: time + this.buffer.duration * 1000 });
        }
      }
      return start.call(this, when, ...args);
    };

    const captions = [];
    document.addEventListener('DOMContentLoaded', () => {
      const list = document.getElementById('caption-list');
      new MutationObserver(() => {
        for (const line of list.children) {
          for (const caption of line.querySelectorAll('.caption-original, .caption-translation')) {
            const text = caption.textContent.trim();
            if (text && !captions.some(entry => entry.element === caption && entry.text === text)) {
              captions.push({ text, time: timestamp(), element: caption });
            }
          }
        }
      }).observe(list, { subtree: true, childList: true, characterData: true });
    });

    let recording;
    window.voiceBridgeTest = {
      async recordOriginal() {
        const context = new AudioContext();
        await context.resume();
        const stream = document.getElementById('remote-audio').srcObject;
        const source = context.createMediaStreamSource(stream);
        const processor = context.createScriptProcessor(1024, 1, 1);
        const frames = [];
        const capture = { context, source, processor, frames, firstAt: null };
        processor.onaudioprocess = event => {
          const frame = new Float32Array(event.inputBuffer.getChannelData(0));
          if (capture.firstAt === null && frame.some(sample => Math.abs(sample) > 0.02)) capture.firstAt = timestamp();
          frames.push(frame);
        };
        source.connect(processor).connect(context.destination);
        recording = capture;
      },
      async finishRecording() {
        const { context, source, processor, frames, firstAt } = recording;
        source.disconnect();
        processor.disconnect();
        await context.close();
        recording = null;
        const length = frames.reduce((total, frame) => total + frame.length, 0);
        const wav = new ArrayBuffer(44 + length * 2);
        const view = new DataView(wav);
        for (const [offset, label] of [[0, 'RIFF'], [8, 'WAVE'], [12, 'fmt '], [36, 'data']]) {
          [...label].forEach((char, index) => view.setUint8(offset + index, char.charCodeAt(0)));
        }
        view.setUint32(4, wav.byteLength - 8, true);
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, context.sampleRate, true);
        view.setUint32(28, context.sampleRate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        view.setUint32(40, length * 2, true);
        let offset = 44;
        for (const frame of frames) for (const sample of frame) {
          view.setInt16(offset, Math.round(Math.max(-1, Math.min(1, sample)) * 32767), true);
          offset += 2;
        }
        const bytes = new Uint8Array(wav);
        let binary = '';
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
        return { wav: btoa(binary), firstAt };
      },
      play(language) {
        if (!input) throw new Error('Call microphone is not ready');
        const { context, destination, buffers } = input;
        const buffer = buffers[language === 'es' ? 1 : 0];
        const data = buffer.getChannelData(0);
        const first = data.findIndex(sample => Math.abs(sample) > 0.02);
        const last = data.findLastIndex(sample => Math.abs(sample) > 0.02);
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(destination);
        const beganAt = timestamp();
        source.start();
        return { beganAt: beganAt + Math.max(0, first) * 1000 / buffer.sampleRate, endedAt: beganAt + Math.max(last, 0) * 1000 / buffer.sampleRate };
      },
      async stats() {
        const reports = await Promise.all(peers.filter(peer => peer.connectionState === 'connected')
          .map(peer => peer.getStats()));
        return reports.flatMap(report => [...report.values()])
          .filter(stat => (stat.kind ?? stat.mediaType) === 'audio');
      },
      captionAfter(source, flags, after) {
        const pattern = new RegExp(source, flags);
        return captions.find(({ text, time }) => time >= after && pattern.test(text))?.time;
      },
      playbackAfter(after) {
        const chunks = playbacks.filter(({ time }) => time >= after);
        if (chunks.length) return {
          beganAt: chunks[0].time,
          endedAt: Math.max(...chunks.map(({ end }) => end)),
        };
      },
    };
  }, fixtures);
}

async function waitForLiveMedia(page) {
  await page.locator('#connection-status[data-state="live"]').waitFor({ timeout: 25000 });
  await page.waitForFunction(async () => {
    const stats = await window.voiceBridgeTest.stats();
    return stats.some(stat => stat.type === 'inbound-rtp' && stat.packetsReceived > 0)
      && stats.some(stat => stat.type === 'outbound-rtp' && stat.packetsSent > 0);
  }, null, { timeout: 25000 });
}

function waitForRoomAction(page, action) {
  return page.waitForResponse(response => {
    const { pathname } = new URL(response.url());
    const request = response.request();
    return pathname === '/api/rooms' && request.method() === 'POST' && request.postDataJSON()?.action === action;
  });
}

async function playAndMeasure({ sender, receiver, direction, language, original, translation, samples }) {
  stage = `recognition and translated captions (${direction})`;
  const utterance = await sender.evaluate(code => window.voiceBridgeTest.play(code), language);
  const matched = await receiver.waitForFunction(({ source, flags, after }) =>
    window.voiceBridgeTest.captionAfter(source, flags, after),
  { source: translation.source, flags: translation.flags, after: utterance.beganAt }, { timeout: 25000 });
  const captionAt = await matched.jsonValue();
  const originalAt = await (await receiver.waitForFunction(({ source, flags, after }) =>
    window.voiceBridgeTest.captionAfter(source, flags, after),
  { source: original.source, flags: original.flags, after: utterance.beganAt })).jsonValue();
  stage = `translated PCM output (${direction})`;
  const ready = await receiver.waitForFunction(after => window.voiceBridgeTest.playbackAfter(after),
    utterance.beganAt, { timeout: 25000 });
  const playback = await ready.jsonValue();
  await receiver.waitForFunction(() => {
    const audio = document.getElementById('translated-audio');
    return !audio.paused && audio.srcObject?.getAudioTracks().some(track => track.readyState === 'live');
  });
  const captionsMs = Math.round(captionAt - utterance.endedAt);
  const audioMs = Math.round(playback.beganAt - utterance.endedAt);
  samples.push({ direction,
    originalOnsetMs: Math.round(originalAt - utterance.beganAt),
    originalEndMs: Math.round(originalAt - utterance.endedAt),
    translatedOnsetMs: Math.round(captionAt - utterance.beganAt),
    translatedEndMs: captionsMs,
    audioOnsetMs: Math.round(playback.beganAt - utterance.beganAt),
    audioEndMs: audioMs,
  });
  // Give the peer's final translated audio chunk time to play before their turn.
  await receiver.waitForFunction(after => {
    const current = window.voiceBridgeTest.playbackAfter(after);
    return current && performance.timeOrigin + performance.now() > current.endedAt + 400;
  }, utterance.beganAt);
}

async function verifyMicrophone(page, language) {
  await page.locator('#consent').check();
  await page.locator('#mic-dialog[open]').waitFor();
  assert.ok(await page.locator('#join').isDisabled());
  await page.locator('#mic-request').click();
  await page.locator('#mic-dialog-status').getByText('Speak and watch the input meter.').waitFor();
  assert.ok(await page.locator('#mic-confirm').isDisabled(), 'silence must not verify the microphone');
  const utterance = await page.evaluate(code => window.voiceBridgeTest.play(code), language);
  await page.locator('#mic-confirm').click();
  await page.waitForFunction(end => performance.timeOrigin + performance.now() > end + 350, utterance.endedAt);
}

try {
  const hostContext = await browser.newContext({
    ...(engine === 'chromium' && { permissions: ['microphone', 'clipboard-read', 'clipboard-write'] }),
  });
  const guestContext = await browser.newContext({
    ...(engine === 'chromium' && { permissions: ['microphone'] }),
    viewport: { width: 390, height: 844 },
    ...(engine !== 'firefox' && { isMobile: true }),
    hasTouch: true,
  });
  const guestSignals = [];
  await guestContext.routeWebSocket(url => url.pathname.startsWith('/rtc'), client => {
    client.connectToServer();
    guestSignals.push(client);
  });

  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  await setUp(host, 'host');
  await setUp(guest, 'guest');
  if (process.env.VOICEBRIDGE_TEST_POOR_NETWORK === '1') {
    assert.equal(engine, 'chromium', 'network emulation uses Chromium CDP');
    const cdp = await guestContext.newCDPSession(guest);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 120, downloadThroughput: 75_000, uploadThroughput: 48_000,
      packetLoss: 8, packetQueueLength: 32, packetReordering: true,
    });
  }

  await host.goto(base);
  await host.locator('#source-language option').first().waitFor({ state: 'attached' });
  assert.equal(await host.locator('#join').isDisabled(), true, 'joining requires consent');
  await host.locator('#language-mode').selectOption('manual');
  await host.locator('#source-language').selectOption('en');
  await host.locator('#target-language').selectOption('en');
  await verifyMicrophone(host, 'en');
  const hostStart = Date.now();
  await host.locator('#join').click();
  await host.waitForFunction(() => {
    const url = new URL(document.getElementById('invite-link').value || location.href);
    return url.pathname === '/call' && /^#invite=[\w-]+$/.test(url.hash);
  });
  const hostConnectionMs = Date.now() - hostStart;
  const invite = await host.locator('#invite-link').inputValue();
  await host.locator('#copy-link').click();
  if (engine === 'chromium') {
    assert.equal(await host.evaluate(() => navigator.clipboard.readText()), invite);
  } else {
    await host.waitForFunction(() => /copied|select/i.test(document.getElementById('copy-status').textContent));
  }

  await guest.goto(invite);
  await guest.locator('#source-language option').first().waitFor({ state: 'attached' });
  await guest.locator('#language-mode').selectOption('auto');
  await guest.locator('#source-language').selectOption('es');
  await guest.locator('#target-language').selectOption('es');
  assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await verifyMicrophone(guest, 'es');
  const guestStart = Date.now();
  const admission = waitForRoomAction(guest, 'join');
  await guest.locator('#join').click();
  const joined = await admission;
  assert.equal(joined.status(), 200);
  const guestSession = await joined.json();

  stage = 'establishing LiveKit audio and translation';
  await Promise.all([host, guest].map(waitForLiveMedia));
  const guestConnectionMs = Date.now() - guestStart;
  await Promise.all([host, guest].map(page => page.waitForFunction(() =>
    document.getElementById('speech-status').textContent === 'Ready')));

  const captureDir = process.env.VOICEBRIDGE_TEST_RTP_CAPTURE_DIR;
  if (captureDir) {
    await mkdir(captureDir, { recursive: true });
    for (const [speaker, listener, code] of [[guest, host, 'es'], [host, guest, 'en']]) {
      await listener.locator('#audio-mode').selectOption('original');
      await listener.evaluate(() => window.voiceBridgeTest.recordOriginal());
      const fixture = await speaker.evaluate(language => window.voiceBridgeTest.play(language), code);
      await listener.waitForFunction(end => performance.timeOrigin + performance.now() > end + 550, fixture.endedAt);
      const capture = await listener.evaluate(() => window.voiceBridgeTest.finishRecording());
      assert.equal(typeof capture.firstAt, 'number', 'the remote original track must contain signal');
      await writeFile(join(captureDir, `${code}.wav`), Buffer.from(capture.wav, 'base64'));
      console.log({ originalLanguage: code, onsetToDecodedAudioMs: Math.round(capture.firstAt - fixture.beganAt) });
      await listener.locator('#audio-mode').selectOption('auto');
    }
  }

  stage = 'rejecting a third participant';
  const third = await guestContext.newPage();
  await setUp(third, 'third');
  await third.goto(invite);
  await verifyMicrophone(third, 'es');
  const fullRoom = waitForRoomAction(third, 'join');
  await third.locator('#join').click();
  assert.equal((await fullRoom).status(), 409, 'a third participant must be refused');
  await third.close();

  const samples = [];
  const measure = async (sender, receiver, role, language) => {
    const english = language === 'en';
    await receiver.locator('#mute[aria-pressed="false"]').click();
    await receiver.locator('#mute[aria-pressed="true"]').waitFor();
    await playAndMeasure({ sender, receiver, language, direction: `${role} ${language}→${english ? 'es' : 'en'}`,
      original: english ? /good morning/i : /buenos días/i,
      translation: english ? /buenos días/i : /good morning/i, samples });
    assert.equal(await receiver.locator('#remote-audio').evaluate(el => el.muted), true);
    await receiver.locator('#audio-mode').selectOption('original');
    await receiver.waitForFunction(() => {
      const original = document.getElementById('remote-audio');
      return !original.muted && !original.paused && document.getElementById('translated-audio').muted;
    });
    await receiver.locator('#audio-mode').selectOption('both');
    await receiver.waitForFunction(() => !document.getElementById('remote-audio').muted
      && !document.getElementById('translated-audio').muted);
    await receiver.locator('#audio-mode').selectOption('auto');
    await receiver.locator('#mute').click();
    await receiver.locator('#mute[aria-pressed="false"]').waitFor();
  };
  const runs = Number(process.env.VOICEBRIDGE_SPEECH_RUNS || 2);
  assert.ok(Number.isInteger(runs) && runs > 0 && runs <= 10);
  for (let index = 0; index < runs; index++) {
    if (process.env.VOICEBRIDGE_TEST_HOST_FIRST === '1') {
      await measure(host, guest, 'host', 'en');
      await measure(guest, host, 'guest', 'es');
    } else {
      await measure(guest, host, 'guest', 'es');
      await measure(host, guest, 'host', 'en');
    }
  }
  await host.locator('#source-language').selectOption('es');
  await guest.locator('#source-language').selectOption('en');
  await host.locator('#target-language').selectOption('es');
  await guest.locator('#target-language').selectOption('en');
  for (let index = 0; index < runs; index++) {
    await measure(host, guest, 'host', 'es');
    await measure(guest, host, 'guest', 'en');
  }
  await guest.locator('#diagnostics summary').click();
  await guest.locator('#diagnostic-values').getByText('Published', { exact: true }).waitFor();
  await guest.locator('#diagnostic-values').getByText('Subscribed', { exact: true }).waitFor();
  await guest.waitForFunction(() =>
    ['Audio RTP packets sent', 'Audio RTP packets received'].every(label =>
      [...document.querySelectorAll('#diagnostic-values dt')].some(term =>
        term.textContent === label && Number(term.nextElementSibling?.textContent) > 0)));


  if (process.env.VOICEBRIDGE_TEST_AZURE_FALLBACK === '1') {
    stage = 'recovering original voice after Azure HTTP failure';
    await guest.route('**/api/azure', route => route.fulfill({
      status: 503, contentType: 'application/json', body: '{"error":"Controlled outage"}',
    }), { times: 1 });
    await guest.evaluate(() => window.voiceBridgeTest.play('en'));
    await guest.waitForFunction(() => !document.getElementById('remote-audio').muted);
    await guest.waitForFunction(() => !document.getElementById('remote-audio').muted);
    await Promise.all([host, guest].map(waitForLiveMedia));
  }

  stage = 'mute and unmute';
  await host.locator('#mute').click();
  await host.locator('#mute[aria-pressed="true"]').waitFor();
  await host.locator('#mute').click();
  await host.locator('#mute[aria-pressed="false"]').waitFor();

  // The signaling proxy passes normal traffic through unchanged. Force a single
  // real transport loss and verify LiveKit resumes with the admitted member.
  stage = 'resuming LiveKit after a transient signaling drop';
  const originalSocketCount = guestSignals.length;
  await guestSignals.at(-1).close({ code: 1011, reason: 'Controlled transport drop' });
  const reconnectDeadline = Date.now() + 20000;
  while (guestSignals.length === originalSocketCount && Date.now() < reconnectDeadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(guestSignals.length > originalSocketCount, 'LiveKit reconnect opens a new signal connection');
  await Promise.all([host, guest].map(waitForLiveMedia));

  stage = 'recovering the same guest after reload';
  await guest.reload();
  await guest.getByRole('heading', { name: 'Reconnect to your call' }).waitFor();
  await guest.locator('#target-language option').first().waitFor({ state: 'attached' });
  assert.equal(await guest.locator('#target-language').inputValue(), 'en');
  await verifyMicrophone(guest, 'en');
  await guest.locator('#join').click();
  await Promise.all([host, guest].map(waitForLiveMedia));

  stage = 'leaving and rejecting the prior app session';
  const departure = waitForRoomAction(guest, 'leave');
  await guest.locator('#leave').click();
  assert.ok((await departure).ok());
  await host.locator('#connection-status[data-state="pending"]').waitFor();
  const replay = await fetch(new URL('/api/token', base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(base).origin },
    body: JSON.stringify({ room: guestSession.room, session: guestSession.session }),
  });
  assert.equal(replay.status, 403, 'a departed app session cannot mint another token');

  stage = 'rejecting a redeemed invitation and ending the room';
  const redeemed = waitForRoomAction(guest, 'check');
  await guest.goto(invite);
  assert.equal((await redeemed).status(), 410);
  await guest.getByRole('heading', { name: 'Invitation unavailable' }).waitFor();
  const termination = waitForRoomAction(host, 'end');
  await host.locator('#leave').click();
  assert.ok((await termination).ok());
  const ended = await guestContext.newPage();
  await setUp(ended, 'ended');
  const closedRoom = waitForRoomAction(ended, 'check');
  await ended.goto(invite);
  assert.equal((await closedRoom).status(), 410, 'an ended invitation cannot be reused');
  await ended.getByRole('heading', { name: 'Invitation unavailable' }).waitFor();

  assert.deepEqual(errors, []);
  console.log({ hostConnectionMs, guestConnectionMs });
  console.table(samples);
  for (const metric of Object.keys(samples[0]).slice(1)) {
    const values = samples.map(sample => sample[metric]).sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    const p50 = values.length % 2 ? values[middle] : Math.round((values[middle - 1] + values[middle]) / 2);
    console.log(`${metric}: p50=${p50} ms p95=${values[Math.ceil(values.length * .95) - 1]} ms (n=${values.length})`);
  }
  console.log('Times use the first and last fixture samples above the activity threshold. PCM times record scheduled playback.');
  console.log('PASS two-way LiveKit RTP and speech transport, mobile viewport, invitation clipboard, consent, capacity, mute, reconnect, single-use admission, departed-session rejection, and room end.');
} catch (error) {
  console.error(`Browser test failed while ${stage}.`);
  for (const [name, page] of pages) {
    if (page.isClosed()) continue;
    const state = await page.evaluate(() => ({
      status: document.getElementById('connection-status')?.textContent,
      speech: document.getElementById('speech-status')?.textContent,
      notice: document.getElementById('notice')?.textContent,
      captions: document.getElementById('caption-list')?.textContent,
    })).catch(() => ({}));
    console.error(name, state);
  }
  if (errors.length) console.error('Browser errors:', errors);
  throw error;
} finally {
  await browser.close();
}
