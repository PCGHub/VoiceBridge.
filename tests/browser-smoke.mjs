import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const base = process.env.VOICEBRIDGE_BASE_URL || 'http://127.0.0.1:3000';
const playwrightPath = process.env.PLAYWRIGHT_CORE_PATH;
const { chromium } = await import(playwrightPath ? pathToFileURL(playwrightPath) : 'playwright-core');
const browser = await chromium.launch({
  ...(process.env.CHROMIUM_PATH && { executablePath: process.env.CHROMIUM_PATH }),
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
});
const errors = [];
const pages = [];

try {
  const hostContext = await browser.newContext({
    permissions: ['microphone', 'clipboard-read', 'clipboard-write'],
  });
  const guestContext = await browser.newContext({
    permissions: ['microphone'],
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });

  for (const context of [hostContext, guestContext]) {
    await context.addInitScript(() => {
      let currentRecognition;
      class TestSpeechRecognition extends EventTarget {
        start() {
          currentRecognition = this;
          this.onstart?.(new Event('start'));
        }
        abort() {
          if (currentRecognition !== this) return;
          currentRecognition = undefined;
          queueMicrotask(() => this.onend?.(new Event('end')));
        }
        stop() { this.abort(); }
      }
      window.SpeechRecognition = TestSpeechRecognition;
      window.webkitSpeechRecognition = TestSpeechRecognition;
      window.testRecognize = text => {
        if (!currentRecognition) return false;
        const result = [{ transcript: text, confidence: 1 }];
        result.isFinal = true;
        currentRecognition.onresult?.({ resultIndex: 0, results: [result] });
        return true;
      };
      const peers = [];
      window.RTCPeerConnection = class extends window.RTCPeerConnection {
        constructor(...args) {
          super(...args);
          peers.push(this);
        }
      };
      window.testGetAudioStats = async () => {
        const reports = await Promise.all(peers.filter(peer => peer.connectionState === 'connected')
          .map(peer => peer.getStats()));
        return reports.flatMap(report => [...report.values()])
          .filter(stat => stat.kind === 'audio');
      };
      window.testSpoken = [];
      window.speechSynthesis.speak = utterance => {
        window.testSpoken.push({ text: utterance.text, lang: utterance.lang });
        setTimeout(() => utterance.onend?.(new Event('end')), 10);
      };
    });
  }

  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  pages.push(['host', host], ['guest', guest]);
  for (const [, page] of pages) page.on('pageerror', error => errors.push(error.message));
  await host.goto(base);
  await host.locator('#source-language option').first().waitFor({ state: 'attached' });
  assert.equal(await host.locator('#join').isDisabled(), true, 'joining requires consent');
  await host.locator('#consent').check();
  await host.locator('#join').click();
  await host.waitForFunction(() => /^#room=[\w-]{43}$/.test(new URL(
    document.getElementById('invite-link')?.value || location.href).hash));
  const invite = await host.locator('#invite-link').inputValue();
  await host.locator('#copy-link').click();
  assert.equal(await host.evaluate(() => navigator.clipboard.readText()), invite);

  await guest.goto(invite);
  await guest.locator('#source-language option').first().waitFor({ state: 'attached' });
  assert.equal(await guest.locator('#source-language').inputValue(), 'es');
  assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await guest.locator('#consent').check();
  await guest.locator('#join').click();

  for (const page of [host, guest]) {
    await page.waitForFunction(() =>
      document.getElementById('connection-status').textContent === 'Connected');
    await page.waitForFunction(async () => {
      const stats = await window.testGetAudioStats();
      return stats.some(stat => stat.type === 'inbound-rtp' && stat.packetsReceived > 0)
        && stats.some(stat => stat.type === 'outbound-rtp' && stat.packetsSent > 0);
    }, null, { timeout: 25000 });
  }
  const third = await guestContext.newPage();
  pages.push(['third', third]);
  third.on('pageerror', error => errors.push(error.message));
  await third.goto(invite);
  await third.locator('#consent').check();
  await third.locator('#join').click();
  await third.locator('#connection-status[data-state="error"]').waitFor();

  const sampleUtterances = [
    { sender: host, receiver: guest, from: 'en', to: 'es', text: 'Good morning, how are you?', expected: /buenos días/i },
    { sender: guest, receiver: host, from: 'es', to: 'en', text: 'Buenos días, ¿cómo estás?', expected: /good morning/i },
  ];
  for (const { sender, receiver, from, to, text, expected } of sampleUtterances) {
    const response = await fetch(new URL('/api/translate', base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: new URL(base).origin },
      body: JSON.stringify({ text, from, to }),
    });
    assert.equal(response.status, 200);
    const { translation } = await response.json();
    assert.match(translation, expected, `Expected a ${from} → ${to} translation`);
    await sender.waitForFunction(utterance => window.testRecognize(utterance), text);
    await receiver.locator('#caption-list').getByText(translation, { exact: true }).waitFor();
    await receiver.locator('#caption-list').getByText(text, { exact: true }).waitFor();
    await sender.locator('#caption-list').getByText(translation, { exact: true }).waitFor();
    await receiver.waitForFunction(({ translation, to }) => window.testSpoken.some(
      spoken => spoken.text === translation && spoken.lang.startsWith(to)), { translation, to });
  }

  await host.locator('#mute').click();
  await host.locator('#mute[aria-pressed="true"]').waitFor();
  assert.equal(await host.evaluate(() => window.testRecognize('Muted speech')), false);
  await host.locator('#mute').click();
  await host.locator('#mute[aria-pressed="false"]').waitFor();
  await guest.locator('#leave').click();
  await guest.locator('#join').waitFor();
  await host.waitForFunction(() =>
    document.getElementById('connection-status').textContent === 'Waiting for guest');
  await host.locator('#leave').click();
  assert.deepEqual(errors, []);
  console.log('PASS invite, consent, mobile layout, two-way LiveKit audio RTP, two-person capacity, real English ↔ Spanish translation, captions, speech output dispatch, mute, and hangup.');
  console.log('Speech recognition results and microphone input were controlled test fixtures. Speech output dispatch was observed without synthesizing sound.');
} catch (error) {
  for (const [name, page] of pages) {
    const state = await page.evaluate(() => ({
      status: document.getElementById('connection-status')?.textContent,
      notice: document.getElementById('notice')?.textContent,
    })).catch(() => ({}));
    console.error(name, state);
  }
  if (errors.length) console.error('Browser errors:', errors);
  throw error;
} finally {
  await browser.close();
}
