import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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

async function setUp(page, name, fixture) {
  pages.push([name, page]);
  page.on('pageerror', error => errors.push(`${name}: ${error.message}`));
  await page.addInitScript(encodedFixture => {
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
      const bytes = Uint8Array.from(atob(encodedFixture), char => char.charCodeAt(0));
      const buffer = await context.decodeAudioData(bytes.buffer);
      for (const track of deviceStream.getTracks()) track.stop();
      input = { context, destination, buffer };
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

    window.voiceBridgeTest = {
      play() {
        if (!input) throw new Error('Call microphone is not ready');
        const { context, destination, buffer } = input;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(destination);
        const beganAt = timestamp();
        source.start();
        return { beganAt, endedAt: beganAt + buffer.duration * 1000 };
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
  }, fixture);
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

async function playAndMeasure({ sender, receiver, direction, original, translation, samples }) {
  stage = `recognition and translated captions (${direction})`;
  const utterance = await sender.evaluate(() => window.voiceBridgeTest.play());
  const matched = await receiver.waitForFunction(({ source, flags, after }) =>
    window.voiceBridgeTest.captionAfter(source, flags, after),
  { source: translation.source, flags: translation.flags, after: utterance.beganAt }, { timeout: 25000 });
  const captionAt = await matched.jsonValue();
  await receiver.locator('#caption-list').getByText(original).last().waitFor();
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
  samples.push({ direction, captionsMs, audioMs });
  // Give the peer's final translated audio chunk time to play before their turn.
  await receiver.waitForFunction(after => {
    const current = window.voiceBridgeTest.playbackAfter(after);
    return current && performance.timeOrigin + performance.now() > current.endedAt + 400;
  }, utterance.beganAt);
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
  await setUp(host, 'host', fixtures[0]);
  await setUp(guest, 'guest', fixtures[1]);

  await host.goto(base);
  await host.locator('#source-language option').first().waitFor({ state: 'attached' });
  assert.equal(await host.locator('#join').isDisabled(), true, 'joining requires consent');
  await host.locator('#language-mode').selectOption('manual');
  await host.locator('#source-language').selectOption('en');
  await host.locator('#target-language').selectOption('es');
  await host.locator('#consent').check();
  await host.locator('#join').click();
  await host.waitForFunction(() => {
    const url = new URL(document.getElementById('invite-link').value || location.href);
    return url.pathname === '/call' && /^#invite=[\w-]+$/.test(url.hash);
  });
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
  await guest.locator('#target-language').selectOption('en');
  assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await guest.locator('#consent').check();
  const admission = waitForRoomAction(guest, 'join');
  await guest.locator('#join').click();
  const joined = await admission;
  assert.equal(joined.status(), 200);
  const guestSession = await joined.json();

  stage = 'establishing LiveKit audio and translation';
  await Promise.all([host, guest].map(waitForLiveMedia));
  await Promise.all([host, guest].map(page => page.waitForFunction(() =>
    document.getElementById('speech-status').textContent === 'Ready')));

  stage = 'rejecting a third participant';
  const third = await guestContext.newPage();
  await setUp(third, 'third', fixtures[1]);
  await third.goto(invite);
  await third.locator('#consent').check();
  const fullRoom = waitForRoomAction(third, 'join');
  await third.locator('#join').click();
  assert.equal((await fullRoom).status(), 409, 'a third participant must be refused');
  await third.close();

  const samples = [];
  const directions = [
    { sender: host, receiver: guest, direction: 'en→es manual recognition', original: /good morning/i, translation: /buenos días/i },
    { sender: guest, receiver: host, direction: 'es→en language detection', original: /buenos días/i, translation: /good morning/i },
  ];
  const runs = Number(process.env.VOICEBRIDGE_SPEECH_RUNS || 2);
  assert.ok(Number.isInteger(runs) && runs > 0 && runs <= 10);
  for (let index = 0; index < runs; index++) {
    for (const direction of directions) await playAndMeasure({ ...direction, samples });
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

  stage = 'guest rejoining and host ending the room';
  await guest.goto(invite);
  await guest.locator('#consent').check();
  await guest.locator('#join').click();
  await Promise.all([host, guest].map(waitForLiveMedia));
  const termination = waitForRoomAction(host, 'end');
  await host.locator('#leave').click();
  assert.ok((await termination).ok());
  await guest.waitForFunction(() => document.getElementById('connection-status').dataset.state !== 'live');
  const ended = await guestContext.newPage();
  await setUp(ended, 'ended', fixtures[1]);
  const closedRoom = waitForRoomAction(ended, 'check');
  await ended.goto(invite);
  assert.equal((await closedRoom).status(), 410, 'an ended invitation cannot be reused');
  await ended.waitForURL(new URL('/', base).href);

  assert.deepEqual(errors, []);
  console.table(samples);
  console.log('Latency is milliseconds from the end of the input waveform to peer caption rendering and the first scheduled non-silent translated audio chunk.');
  console.log('PASS real two-way LiveKit RTP, STT/MT/TTS, mobile viewport, invitation clipboard, consent, capacity, mute, reconnect, leave/rejoin, departed-session rejection, and room end.');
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
