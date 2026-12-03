import { AzureClient } from '../azure-client.js';

const preferenceTopic = 'voicebridge-v3-preferences';
const speechTopic = 'voicebridge-azure-v1';
const languageCodes = new Set(['en', 'es']);
const playbackModes = new Set(['original', 'translated', 'both']);
const captionTypes = new Set(['partial', 'recognized', 'translated']);
const speechId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pcmPacketBytes = 8192;
const maxPcmPerPhrase = 576_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function createDirectSpeechTransport({ callId, getToken, isActive, fetcher = fetch }) {
  return async (_path, options) => {
    const token = getToken();
    if (!token || !isActive()) throw new Error('Call unavailable.');
    const { from, to, voice, audio, encoding } = JSON.parse(options.body);
    return fetcher('/api/direct-azure', {
      ...options,
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: callId, from, to, voice, audio, encoding }),
    });
  };
}

function validateSettings(settings) {
  if (!(settings?.from === 'auto' || languageCodes.has(settings?.from))
    || !languageCodes.has(settings?.listen)) {
    throw new Error('Choose English or Spanish for the call.');
  }
  return { from: settings.from, listen: settings.listen };
}

function parsePacket(bytes, maxBytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > maxBytes) return null;
  try {
    const packet = JSON.parse(decoder.decode(bytes));
    return packet && typeof packet === 'object' && !Array.isArray(packet) ? packet : null;
  } catch {
    return null;
  }
}

function withinCaptionBounds(text) {
  return typeof text === 'string' && text.length > 0 && text.length <= 400;
}

export async function createDirectSpeech({
  room,
  context,
  track,
  callId,
  memberId,
  peerId,
  getToken,
  isActive,
  settings,
  playback = 'translated',
  onCaption,
  onState,
  onUnavailable,
  onOriginalAudio,
}) {
  let preferences = validateSettings(settings);
  let remote = null;
  let remoteDetected = null;
  let remoteUnavailable = false;
  let closed = false;
  let playbackMode = playbackModes.has(playback) ? playback : 'translated';
  const recent = new Map();
  const isCallActive = () => !closed && isActive() && room.state === 'connected';
  const hasPeer = () => isCallActive() && Boolean(remote) && room.remoteParticipants.has(peerId);
  const publish = (bytes, topic) => {
    if (!isCallActive() || !room.remoteParticipants.has(peerId)) return Promise.resolve();
    return room.localParticipant.publishData(bytes, { topic, reliable: true, destinationIdentities: [peerId] });
  };

  function applyPlayback() {
    const partnerLanguage = remoteDetected ?? (remote?.from === 'auto' ? null : remote?.from);
    const requiresTranslation = partnerLanguage && partnerLanguage !== preferences.listen;
    const canTranslate = hasPeer() && !remoteUnavailable && context.state === 'running';
    const translated = playbackMode !== 'original' && canTranslate && partnerLanguage !== preferences.listen;
    speech.setAudible(Boolean(translated));
    onOriginalAudio(!(playbackMode === 'translated' && requiresTranslation && canTranslate));
  }

  function showCaption(event) {
    if (!isCallActive()) return;
    if (event.speaker === peerId && languageCodes.has(event.from)) {
      remoteDetected = event.from;
      if (event.type === 'translated' && event.to === preferences.listen) remoteUnavailable = false;
      applyPlayback();
    }
    onCaption(event);
  }

  function unavailable(message) {
    remoteUnavailable = true;
    applyPlayback();
    onUnavailable(message);
  }

  const events = {
    onEvent(event) {
      if (captionTypes.has(event.type)) showCaption(event);
      else if (event.type === 'error' && isCallActive()) onUnavailable(event.message);
    },
    onState(state) {
      if (!closed) onState(state);
    },
  };
  const speech = new AzureClient(context, context.destination, events, {
    member: { speaker: memberId },
    publish,
    hasPeer,
    onUnavailable: unavailable,
    acceptsLanguage: (language) => language === preferences.listen,
    requestSpeech: createDirectSpeechTransport({ callId, getToken, isActive: isCallActive }),
  });

  function updateSpeech() {
    if (remote) speech.update({ from: preferences.from, to: remote.listen });
    else speech.cancelInput();
  }

  function announce(request = false) {
    return publish(encoder.encode(JSON.stringify({
      type: 'preferences', ...preferences, request,
    })), preferenceTopic).catch(() => {});
  }

  function receivePreferences(packet) {
    try {
      const next = validateSettings(packet);
      if (packet.type !== 'preferences' || typeof packet.request !== 'boolean') return;
      if (remote?.from !== next.from || remote?.listen !== next.listen) {
        remoteDetected = null;
        remote = next;
        updateSpeech();
        applyPlayback();
      }
      if (packet.request) void announce();
    } catch {
      // Unrecognized preferences do not change the active translation path.
    }
  }

  function receiveSpeech(packet, bytes, topic) {
    if (packet.type === 'unavailable') {
      speech.receivePeer(bytes, peerId, topic);
      return;
    }
    if (typeof packet.id !== 'string' || !speechId.test(packet.id) || packet.to !== preferences.listen) return;
    if (captionTypes.has(packet.type)) {
      if (!withinCaptionBounds(packet.text) || (packet.from !== undefined && !languageCodes.has(packet.from))) return;
      if (packet.type === 'translated') {
        if (!withinCaptionBounds(packet.translation) || !languageCodes.has(packet.from) || recent.has(packet.id)) return;
        recent.set(packet.id, { receivedAt: performance.now(), bytes: 0 });
        if (recent.size > 12) recent.delete(recent.keys().next().value);
      } else if (recent.has(packet.id)) {
        return;
      }
    } else if (packet.type === 'audio') {
      const phrase = recent.get(packet.id);
      if (!phrase || performance.now() - phrase.receivedAt > 20_000
        || !speech.audible || typeof packet.pcm !== 'string'
        || packet.pcm.length > Math.ceil(pcmPacketBytes / 3) * 4
        || packet.pcm.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(packet.pcm)) return;
      const padding = packet.pcm.endsWith('==') ? 2 : packet.pcm.endsWith('=') ? 1 : 0;
      const length = packet.pcm.length / 4 * 3 - padding;
      if (!length || length % 2 || length > pcmPacketBytes || phrase.bytes + length > maxPcmPerPhrase) return;
      phrase.bytes += length;
    } else {
      return;
    }
    speech.receivePeer(bytes, peerId, topic);
  }

  function receive(bytes, participant, _kind, topic) {
    if (!isCallActive() || participant?.identity !== peerId) return;
    if (topic === preferenceTopic) {
      const packet = parsePacket(bytes, 256);
      if (packet) receivePreferences(packet);
    } else if (topic === speechTopic && hasPeer()) {
      const packet = parsePacket(bytes, 12_000);
      if (packet) receiveSpeech(packet, bytes, topic);
    }
  }

  function clearPeer() {
    recent.clear();
    remote = null;
    remoteDetected = null;
    remoteUnavailable = false;
    speech.clearAudio();
    speech.cancelInput();
    applyPlayback();
  }

  function reconnect() {
    clearPeer();
    void announce(true);
  }

  function participantConnected(participant) {
    if (participant.identity === peerId) void announce(true);
  }

  function participantDisconnected(participant) {
    if (participant.identity === peerId) clearPeer();
  }

  const listeners = [
    ['dataReceived', receive],
    ['participantConnected', participantConnected],
    ['participantDisconnected', participantDisconnected],
    ['reconnecting', clearPeer],
    ['reconnected', reconnect],
    ['disconnected', clearPeer],
  ];

  function close() {
    if (closed) return;
    closed = true;
    for (const [event, listener] of listeners) room.off(event, listener);
    context.removeEventListener('statechange', applyPlayback);
    speech.close();
    recent.clear();
    onOriginalAudio(true);
  }

  try {
    for (const [event, listener] of listeners) room.on(event, listener);
    context.addEventListener('statechange', applyPlayback);
    speech.connect({ speaker: memberId }, { from: preferences.from, to: preferences.listen });
    await speech.capture(track);
    if (!isActive()) throw new Error('Call ended before translation could start.');
    applyPlayback();
    void announce(true);
  } catch (error) {
    close();
    throw error;
  }

  return {
    update(nextSettings) {
      if (closed) return;
      const next = validateSettings(nextSettings);
      if (next.from === preferences.from && next.listen === preferences.listen) return;
      if (next.listen !== preferences.listen) {
        recent.clear();
        speech.clearAudio();
        remoteUnavailable = false;
      }
      preferences = next;
      updateSpeech();
      applyPlayback();
      void announce();
    },
    setMuted(muted) { speech.setMuted(muted); },
    setPlayback(mode) {
      if (closed || !playbackModes.has(mode)) return;
      playbackMode = mode;
      applyPlayback();
    },
    get diagnostics() { return { ...speech.diagnostics }; },
    close,
  };
}
