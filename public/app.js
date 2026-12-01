import { AzureClient } from "./azure-client.js";
import { SpeechClient } from "./speech-client.js";

const ui = Object.fromEntries(
  [...document.querySelectorAll("[id]")].map((element) => [element.id, element]),
);
const liveKit = window.LivekitClient;
liveKit?.setLogLevel("warn");
const AudioContextClass = window.AudioContext ?? window.webkitAudioContext;
const invitationPattern = /^[A-Za-z0-9_-]{32,150}$/;
const topic = "voicebridge-preferences";
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const defaultVoices = [
  { id: "en-heart", language: "en", label: "Heart" },
  { id: "en-adam", language: "en", label: "Adam" },
  { id: "es-dora", language: "es", label: "Dora" },
  { id: "es-alex", language: "es", label: "Alex" },
  { id: "es-santa", language: "es", label: "Santa" },
];

let config;
let languages = new Map();
let voices = defaultVoices;
let pendingInvite = null;
let resumeMembership = null;
let micGate = null;
let inviteBlocked = false;
const recoveryKey = "voicebridge-v22-membership";

function storeMembership(membership) {
  if (membership && languages.size) {
    membership = { ...membership, spoken: ui["source-language"].value, listening: ui["target-language"].value };
  }
  resumeMembership = membership;
  try {
    if (membership) sessionStorage.setItem(recoveryKey, JSON.stringify(membership));
    else sessionStorage.removeItem(recoveryKey);
  } catch { /* Recovery remains available in memory. */ }
}

let activeCall = null;
let glossary = [];
let noticeKind;
let testMicrophone = null;
let speakerTestContext = null;

function showNotice(message, kind = null) {
  ui.notice.textContent = message;
  ui.notice.hidden = !message;
  noticeKind = kind;
}

function setStatus(label, state) {
  ui["connection-label"].textContent = label;
  ui["connection-status"].dataset.state = state;
  document.querySelector(".call-panel").toggleAttribute("data-live", state === "live");
}

function toggleJoin() {
  ui.join.disabled = !config || config.liveKitReady === false || !liveKit
    || !window.isSecureContext || !navigator.mediaDevices?.getUserMedia
    || !ui.consent.checked || !!activeCall || inviteBlocked || ui["mic-dialog"].open || !micGate?.verified
    || micGate.track?.readyState !== "live";
  ui["prepare-mic"].disabled = !config || !ui.consent.checked || !!activeCall || inviteBlocked;
}

function setPage(invited = false) {
  const inCall = !!activeCall?.connected;
  ui["page-title"].textContent = inCall
    ? "Conversation room"
    : invited ? "Join a conversation" : "Speak in your own language.";
  ui["page-description"].textContent = inCall
    ? "Original audio, translated voices, and captions in one place."
    : invited
      ? "Choose your language and microphone before you join."
      : "Make a private voice call with live English and Spanish captions and translated audio.";
  ui["call-heading"].textContent = inCall ? "Voice call" : invited ? "Incoming invitation" : "New voice call";
  ui["room-status"].textContent = invited
    ? "You were invited to a two-person voice call."
    : "Start a two-person room, then share its invitation.";
  if (!inCall && resumeMembership) {
    ui["page-title"].textContent = "Reconnect to your call";
    ui["room-status"].textContent = "Verify your microphone to reconnect with the same session.";
  }
  ui.join.textContent = resumeMembership ? "Reconnect" : invited ? "Join call" : "New call";
}

class RequestError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

async function post(path, data, { keepalive = false } = {}) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    cache: "no-store",
    signal: AbortSignal.timeout(12_000),
    keepalive,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new RequestError(typeof result.error === "string" ? result.error : "The call service is unavailable.", response.status);
  }
  return result;
}

function roomAction(action, data, options) {
  return post("/api/rooms", { action, ...data }, options);
}

function membershipData(call) {
  return { room: call.membership.room, session: call.membership.session };
}

function showInvite(call) {
  const { invite, inviteExpiresAt } = call.membership;
  if (!invite) return;
  const url = new URL("/call", location.origin);
  url.hash = new URLSearchParams({ invite });
  ui["invite-link"].value = url.href;
  ui["invite-panel"].hidden = false;
  if (inviteExpiresAt) {
    const expires = new Date(inviteExpiresAt);
    if (!Number.isNaN(expires.valueOf())) {
      const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(expires);
      ui["invite-description"].textContent = `Share privately with one person. This link expires at ${time}.`;
    }
  }
}

function selectOptions(select, options, selected) {
  select.replaceChildren();
  for (const { value, label } of options) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
  if (options.some(({ value }) => value === selected)) select.value = selected;
}

function labelFor(code) {
  return languages.get(code)?.label ?? code;
}

function alternateLanguage(current) {
  return [...languages.keys()].find((code) => code !== current) ?? current;
}

function activeTarget() {
  return activeCall?.partnerListening ?? alternateLanguage(ui["source-language"].value);
}

function updateVoiceOptions() {
  const target = activeTarget();
  const selected = ui.voice.value;
  const options = voices.filter((voice) => voice.language === target)
    .map(({ id, label }) => ({ value: id, label }));
  selectOptions(ui.voice, [{ value: "", label: "Default voice" }, ...options], selected);
}

function updateLanguages() {
  const source = ui["source-language"].value;
  ui["local-language"].textContent = ui["language-mode"].value === "auto"
    ? `${labelFor(source)} · Auto detect` : labelFor(source);
  const guest = activeCall?.guestLanguage;
  ui["target-language"].disabled = !config;
  ui["remote-language"].textContent = activeCall?.room.remoteParticipants.size
    ? (guest ? labelFor(guest) : "Language pending") : "Awaiting guest";
  updateVoiceOptions();
}

function settings() {
  return {
    from: ui["language-mode"].value === "auto" ? "auto" : ui["source-language"].value,
    to: activeTarget(),
    ...(ui.voice.value && { voice: ui.voice.value }),
    glossary,
  };
}

function updateSpeech() {
  activeCall?.speech?.update(settings());
}

function updateCallStatus(call) {
  if (activeCall !== call || !call.connected) return;
  const guest = call.room.remoteParticipants.values().next().value;
  const present = !!guest;
  if (present) call.invitationUsed = true;
  ui["guest-name"].textContent = guest?.name || "Guest";
  ui["remote-person"].toggleAttribute("data-active", present);
  document.body.toggleAttribute("data-guest-present", present);
  setStatus(present ? "Connected" : "Waiting for guest", present ? "live" : "pending");
  ui["room-status"].textContent = present
    ? "Your call is live."
    : call.membership.role === "host"
      ? (call.invitationUsed ? "Waiting for the guest to reconnect. Start a new call if they left." : "Share the invitation to bring in your guest.")
      : "Waiting for the other participant to reconnect.";
  updateLanguages();
}

async function publishLanguage(call) {
  if (activeCall !== call || !call.connected || !call.room.remoteParticipants.size) return;
  try {
    const payload = encoder.encode(JSON.stringify({ language: ui["source-language"].value, listening: ui["target-language"].value }));
    await call.room.localParticipant.publishData(payload, { reliable: true, topic });
  } catch {
    // Room reconnect events retry the announcement.
  }
}

function receiveLanguage(call, bytes, participant, receivedTopic) {
  if (activeCall !== call || receivedTopic !== topic || !participant || bytes.length > 256) return;
  try {
    const { language, listening } = JSON.parse(decoder.decode(bytes));
    if (!languages.has(language)) return;
    const first = !call.guestLanguage;
    if (call.guestLanguage !== language) call.partnerDetected = null;
    call.guestLanguage = language;
    call.partnerListening = languages.has(listening) ? listening : language;
    applyAudioMode();
    updateLanguages();
    updateSpeech();
    if (first) void publishLanguage(call);
  } catch {
    // Ignore updates that aren't recognized preference messages.
  }
}

function renderCaption(call, event) {
  if (typeof event.text !== "string" || !event.text.trim() || !event.id) return;
  if (event.text.length > 4000 || typeof event.speaker !== "string") return;
  const key = `${event.speaker}:${event.id}`;
  const transcript = ui.transcript;
  const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 35;
  const speaker = event.speaker === call.speaker ? "You" : ui["guest-name"].textContent;
  let entry = call.captions.get(key);

  if (!entry) {
    const line = document.createElement("li");
    line.className = "caption-line";

    const attribution = document.createElement("div");
    attribution.className = "caption-speaker";
    attribution.textContent = speaker;

    const pair = document.createElement("span");
    pair.className = "caption-pair";
    attribution.append(pair);

    const original = document.createElement("p");
    original.className = "caption-original";

    const translation = document.createElement("p");
    translation.className = "caption-translation";

    line.append(attribution, original, translation);
    ui["empty-captions"].hidden = true;
    ui["caption-list"].append(line);
    entry = { line, pair, original, translation };
    call.captions.set(key, entry);
    if (call.captions.size > 120) {
      const oldest = call.captions.keys().next().value;
      call.captions.get(oldest).line.remove();
      call.captions.delete(oldest);
    }
  }

  const from = languages.has(event.from) ? event.from : "";
  const to = languages.has(event.to) ? event.to : "";
  entry.pair.textContent = from && to ? `${labelFor(from)} → ${labelFor(to)}` : labelFor(from);
  entry.original.lang = from;
  entry.original.textContent = event.text;
  entry.translation.lang = to;
  entry.translation.toggleAttribute("data-pending", event.type !== "translated");
  if (typeof event.translation === "string" && event.translation.length <= 6000) {
    entry.translation.textContent = event.translation;
  } else if (event.type === "recognized") {
    entry.translation.textContent = "Translating…";
  }
  if (atBottom) transcript.scrollTop = transcript.scrollHeight;
}

function speechEvent(call, event) {
  if (activeCall !== call) return;
  if (event.type === "ready") {
    call.speaker = event.speaker;
    call.speechAttempts = 0;
    if (Array.isArray(event.voices)) {
      voices = event.voices.filter((voice) => typeof voice?.id === "string"
        && typeof voice.label === "string" && languages.has(voice.language));
      updateVoiceOptions();
    }
    if (noticeKind === "speech") showNotice("");
  } else if (["recognized", "translated", "partial"].includes(event.type)) {
    if (event.speaker !== call.speaker && languages.has(event.from)) {
      call.partnerDetected = event.from;
      if (event.type === "translated" && event.to === ui["target-language"].value) call.translationUnavailable = false;
      applyAudioMode();
    }
    renderCaption(call, event);
  } else if (event.type === "error") {
    showNotice(typeof event.message === "string" ? event.message : "Speech translation is temporarily unavailable.", "speech");
  }
}

function speechState(call, state) {
  if (activeCall === call) {
    ui["speech-status"].textContent = state;
    applyAudioMode();
  }
}

async function reconnectSpeech(call) {
  if (activeCall !== call || !call.connected) return;
  call.speechAttempts += 1;
  if (call.speechAttempts > 3) {
    speechState(call, "Unavailable");
    showNotice("Translation disconnected. You can still switch to original voice.", "speech");
    return;
  }
  clearTimeout(call.speechRetry);
  call.speechRetry = setTimeout(async () => {
    if (activeCall !== call) return;
    try {
      const credentials = await post("/api/token", membershipData(call));
      if (activeCall !== call) return;
      if (!credentials.speech) {
        speechState(call, "Unavailable");
        return;
      }
      call.speech.connect(credentials.speech, settings());
    } catch (error) {
      if (error.status === 410) void endCall("This call has ended.", "none");
      else void reconnectSpeech(call);
    }
  }, 1000 * call.speechAttempts);
}

async function playAudio(audio) {
  if (!audio.srcObject || audio.muted) return;
  try {
    await audio.play();
  } catch {
    if (activeCall) ui["enable-audio"].hidden = false;
  }
}

function applyAudioMode() {
  const mode = ui["audio-mode"].value;
  const original = ui["remote-audio"];
  const translated = ui["translated-audio"];
  const partnerLanguage = activeCall?.partnerDetected ?? activeCall?.guestLanguage;
  const needsTranslation = Boolean(partnerLanguage && partnerLanguage !== ui["target-language"].value);
  const translationReady = activeCall?.speech?.ready && !activeCall?.translationUnavailable && activeCall.room.state === "connected";
  original.muted = (mode === "auto" || mode === "translated") && needsTranslation && !!translationReady;
  translated.muted = mode === "original" || !needsTranslation;
  activeCall?.speech?.setAudible(!translated.muted);
  void playAudio(original);
  void playAudio(translated);
}

async function applySpeaker(audio) {
  if (typeof audio.setSinkId === "function") {
    await audio.setSinkId(ui["speaker-device"].value);
  }
}

function reconcileAudio(call, excluded, subscribedTrack) {
  if (activeCall !== call) return;
  const remote = subscribedTrack ?? [...call.room.remoteParticipants.values()]
    .flatMap(participant => [...participant.audioTrackPublications.values()])
    .find(publication => publication.isSubscribed && publication.track && publication.track !== excluded)?.track;
  if (remote && remote !== call.remoteTrack) {
    const audio = ui["remote-audio"];
    call.remoteTrack?.detach(audio);
    remote.attach(audio);
    call.remoteTrack = remote;
    void applySpeaker(audio).catch(() => {
      ui["device-status"].textContent = "The selected speaker could not be opened.";
    });
  }
  applyAudioMode();
}

function showMediaUnlock(call) {
  if (activeCall === call && (call.context?.state === "suspended"
    || call.context?.state === "interrupted" || !call.room.canPlaybackAudio)) {
    ui["enable-audio"].hidden = false;
  }
}

async function readAudioRtp(track, direction, counter) {
  try {
    const report = await track?.getRTCStatsReport();
    if (!report) return "—";
    let packets;
    report.forEach(stat => {
      if (stat.type === direction && (stat.kind ?? stat.mediaType) === "audio" && Number.isFinite(stat[counter])) {
        packets = (packets ?? 0) + stat[counter];
      }
    });
    return packets ?? "—";
  } catch {
    return "—";
  }
}

async function updateDiagnostics(call) {
  if (activeCall !== call || !ui.diagnostics.open || call.diagnosticsPending) return;
  call.diagnosticsPending = true;
  const [sent, received] = await Promise.all([
    readAudioRtp(call.mic, "outbound-rtp", "packetsSent"),
    readAudioRtp(call.remoteTrack, "inbound-rtp", "packetsReceived"),
  ]);
  call.diagnosticsPending = false;
  if (activeCall !== call || !ui.diagnostics.open) return;
  const mic = call.mic?.mediaStreamTrack;
  const published = [...call.room.localParticipant.audioTrackPublications.values()].some(item => item.track === call.mic);
  const stats = call.speech?.diagnostics ?? {};
  const rows = {
    Role: call.membership?.role ?? "Joining",
    "Microphone permission": mic ? "Granted" : "Pending",
    "Microphone track": mic ? (call.muted ? "Muted" : mic.readyState) : "Unavailable",
    "Microphone activity": call.muted ? "Muted" : stats.microphoneAt && performance.now() - stats.microphoneAt < 1200 ? "Voice detected" : "Quiet / waiting",
    "Local publication": published ? "Published" : "Pending",
    "Remote subscription": call.remoteTrack ? "Subscribed" : "Waiting",
    "Audio RTP packets sent": sent,
    "Audio RTP packets received": received,
    "Original playback": ui["remote-audio"].muted ? "Disabled by mode" : ui["remote-audio"].paused ? "Waiting" : "Playing",
    "AudioContext": call.context?.state ?? "Unavailable",
    LiveKit: call.room.state,
    "Speech engine": ui["speech-status"].textContent,
    "Detected source": stats.detected ?? "—",
    Target: activeTarget() || "—",
    "Azure request": stats.request ?? "—",
    "Recognition after speech end": stats.recognition ?? "—",
    "Translation after speech end": stats.translation ?? "—",
    "Peer caption to first audio scheduled": stats.audio ?? "—",
    "Last error code": stats.error ?? "—",
    Reconnects: call.reconnects ?? 0,
  };
  const elements = Object.entries(rows).flatMap(([key, value]) => {
    const label = document.createElement("dt");
    const detail = document.createElement("dd");
    label.textContent = key;
    detail.textContent = String(value);
    return [label, detail];
  });
  ui["diagnostic-values"].replaceChildren(...elements);
}

function attachRoomEvents(call) {
  const { RoomEvent, Track } = liveKit;
  const room = call.room;
  room.on(RoomEvent.ParticipantConnected, () => {
    if (activeCall !== call) return;
    call.translationUnavailable = false;
    updateCallStatus(call);
    void publishLanguage(call);
  });
  room.on(RoomEvent.ParticipantDisconnected, () => {
    if (activeCall !== call) return;
    call.speech?.cancelInput?.();
    call.guestLanguage = null;
    call.partnerListening = null;
    call.partnerDetected = null;
    applyAudioMode();
    updateCallStatus(call);
    updateSpeech();
    if (call.membership.role === "guest") void heartbeat(call);
  });
  room.on(RoomEvent.TrackSubscribed, (track) => {
    if (activeCall === call && track.kind === Track.Kind.Audio) reconcileAudio(call, null, track);
  });
  room.on(RoomEvent.TrackUnsubscribed, (track) => {
    if (activeCall !== call || track !== call.remoteTrack) return;
    track.detach(ui["remote-audio"]);
    call.remoteTrack = null;
    reconcileAudio(call, track);
  });
  room.on(RoomEvent.DataReceived, (bytes, participant, _kind, receivedTopic) => {
    if (activeCall !== call || !participant) return;
    receiveLanguage(call, bytes, participant, receivedTopic);
    call.speech?.receivePeer?.(bytes, participant.identity, receivedTopic);
  });
  room.on(RoomEvent.ConnectionQualityChanged, (quality, participant) => {
    if (activeCall !== call || participant !== room.localParticipant) return;
    const labels = { excellent: "Excellent", good: "Good", poor: "Poor", lost: "Lost", unknown: "Checking" };
    ui["connection-quality"].textContent = labels[quality] ?? "Checking";
  });
  room.on(RoomEvent.Reconnecting, () => {
    if (activeCall !== call) return;
    call.reconnects = (call.reconnects || 0) + 1;
    call.speech?.cancelInput?.();
    applyAudioMode();
    setStatus("Reconnecting", "pending");
    ui["connection-quality"].textContent = "Reconnecting";
  });
  room.on(RoomEvent.Reconnected, () => {
    if (activeCall !== call) return;
    reconcileAudio(call);
    showMediaUnlock(call);
    updateCallStatus(call);
    ui["connection-quality"].textContent = "Checking";
    void publishLanguage(call);
    void heartbeat(call);
  });
  room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
    if (activeCall === call && !room.canPlaybackAudio) ui["enable-audio"].hidden = false;
  });
  room.on(RoomEvent.Disconnected, () => {
    if (activeCall === call && call.connected) {
      void endCall("Connection lost. You can reconnect using this session.", "recover");
    }
  });
}

async function heartbeat(call) {
  if (activeCall !== call || call.heartbeatPending || !call.membership) return;
  call.heartbeatPending = true;
  try {
    const result = await roomAction("heartbeat", membershipData(call));
    if (activeCall !== call) return;
    if (result.status !== "open") void endCall("This call has ended.", "none");
  } catch (error) {
    if (activeCall === call && [403, 410].includes(error.status)) {
      void endCall("This call has ended.", "none");
    }
  } finally {
    call.heartbeatPending = false;
  }
}

function microphoneConstraints() {
  const device = ui["microphone-device"].value;
  return {
    echoCancellation: true, noiseSuppression: true, autoGainControl: true,
    ...(device && { deviceId: { exact: device } }),
  };
}

function microphoneError(error) {
  if (error.name === "NotAllowedError" || error.name === "SecurityError") {
    return "Microphone access was denied. Allow it in your browser settings and try again.";
  }
  if (["NotFoundError", "NotReadableError", "OverconstrainedError"].includes(error.name)) {
    return "The selected microphone is unavailable. Choose another device and try again.";
  }
  return error.message || "Couldn’t start the call.";
}

async function setupSpeech(call, credentials) {
  if (!call.context || !credentials) {
    speechState(call, "Unavailable");
    ui["audio-mode"].value = "original";
    applyAudioMode();
    showNotice("Speech translation is unavailable on this connection. Original voice is active.", "speech");
    return;
  }

  const output = call.context.createMediaStreamDestination();
  ui["translated-audio"].srcObject = output.stream;
  try {
    await applySpeaker(ui["translated-audio"]);
  } catch {
    ui["device-status"].textContent = "The selected speaker could not be opened.";
  }
  if (activeCall !== call) return;
  const events = {
    acceptsLanguage: (code) => code === ui["target-language"].value,
    onEvent: (event) => speechEvent(call, event),
    onState: (state) => speechState(call, state),
    onReconnect: () => void reconnectSpeech(call),
  };
  call.speech = credentials.transport === "azure"
    ? new AzureClient(call.context, output, events, {
      member: { ...membershipData(call), speaker: credentials.speaker },
      hasPeer: () => activeCall === call && call.connected && call.room.state === "connected"
        && call.room.remoteParticipants.size > 0,
      acceptsLanguage: (code) => code === ui["target-language"].value,
      publish: (data, topic) => call.room.localParticipant.publishData(data, { reliable: true, topic }),
      onUnavailable: (message) => {
        if (activeCall !== call) return;
        call.translationUnavailable = true;
        applyAudioMode();
        showNotice(message, "speech");
      },
    })
    : new SpeechClient(call.context, output, events);
  applyAudioMode();
  try {
    await call.speech.capture(call.mic.mediaStreamTrack);
    if (activeCall === call) call.speech.connect(credentials, settings());
  } catch {
    if (activeCall !== call) return;
    call.speech.close();
    call.speech = null;
    speechState(call, "Unavailable");
    ui["audio-mode"].value = "original";
    applyAudioMode();
    showNotice("Your browser could not capture audio for translation. Original voice is active.", "speech");
  }
}

function stopMicMeter(gate) {
  cancelAnimationFrame(gate.frame);
  gate.source?.disconnect();
  void gate.context?.close().catch(() => {});
  gate.source = null;
  gate.context = null;
}

function closeMicGate() {
  if (micGate) {
    stopMicMeter(micGate);
    clearTimeout(micGate.timeout);
    micGate.track?.stop();
    micGate = null;
  }
  if (ui["mic-dialog"].open) ui["mic-dialog"].close();
  toggleJoin();
}

function openMicGate() {
  if (activeCall || ui["prepare-mic"].disabled || ui["mic-dialog"].open) return;
  closeMicGate();
  stopMicrophoneTest();
  ui["mic-dialog-level"].value = 0;
  ui["mic-confirm"].disabled = true;
  ui["mic-request"].disabled = false;
  ui["mic-dialog-status"].textContent = "Allow access, then speak to verify your microphone.";
  ui["mic-dialog"].showModal();
}

async function requestMic() {
  if (!AudioContextClass || !navigator.mediaDevices?.getUserMedia) {
    ui["mic-dialog-status"].textContent = "Microphone verification needs a supported browser and HTTPS.";
    return;
  }
  if (micGate) {
    stopMicMeter(micGate);
    micGate.track?.stop();
  }
  const gate = { context: new AudioContextClass(), verified: false };
  micGate = gate;
  ui["mic-request"].disabled = true;
  ui["mic-confirm"].disabled = true;
  void gate.context.resume().catch(() => {});
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints() });
    const track = stream.getAudioTracks()[0];
    if (micGate !== gate) {
      stream.getTracks().forEach(item => item.stop());
      return;
    }
    if (!track || track.readyState !== "live") throw new Error("No live microphone was found.");
    gate.track = track;
    gate.source = gate.context.createMediaStreamSource(stream);
    const analyzer = gate.context.createAnalyser();
    gate.source.connect(analyzer);
    const samples = new Uint8Array(analyzer.fftSize);
    let activeFrames = 0;
    ui["mic-dialog-status"].textContent = "Speak and watch the input meter.";
    const measure = () => {
      if (micGate !== gate || !gate.context) return;
      analyzer.getByteTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, sample) => sum + ((sample - 128) / 128) ** 2, 0) / samples.length);
      ui["mic-dialog-level"].value = Math.min(1, rms * 8);
      if (rms >= 0.009 && track.readyState === "live" && !track.muted) activeFrames++;
      if (activeFrames >= 3 && !gate.verified) {
        gate.verified = true;
        ui["mic-confirm"].disabled = false;
        ui["mic-dialog-status"].textContent = "Microphone signal verified.";
      }
      gate.frame = requestAnimationFrame(measure);
    };
    track.addEventListener("ended", () => {
      if (micGate !== gate) return;
      gate.verified = false;
      ui["mic-confirm"].disabled = true;
      ui["mic-dialog-status"].textContent = "Microphone disconnected. Select a device and try again.";
      toggleJoin();
    });
    measure();
  } catch (error) {
    if (micGate !== gate) return;
    stopMicMeter(gate);
    gate.track?.stop();
    ui["mic-dialog-status"].textContent = microphoneError(error);
  } finally {
    if (micGate === gate) ui["mic-request"].disabled = false;
  }
}

async function startCall() {
  if (activeCall || ui.join.disabled) return;
  stopMicrophoneTest();
  const invite = pendingInvite;
  const recovery = resumeMembership;
  const verifiedTrack = micGate.track;
  micGate.track = null;
  closeMicGate();
  const call = {
    room: new liveKit.Room(),
    context: AudioContextClass ? new AudioContextClass() : null,
    connected: false,
    mic: null,
    speech: null,
    membership: null,
    guestLanguage: null,
    captions: new Map(),
    speechAttempts: 0,
  };
  activeCall = call;
  toggleJoin();
  void call.context?.resume().catch(() => showMediaUnlock(call));
  call.context?.addEventListener("statechange", () => showMediaUnlock(call));
  void call.room.startAudio().catch(() => showMediaUnlock(call));
  showNotice("");
  setStatus("Connecting", "pending");
  ui["room-status"].textContent = "Connecting your microphone and call.";
  ui["caption-list"].replaceChildren();
  ui["empty-captions"].hidden = false;
  ui.consent.disabled = true;
  ui["microphone-device"].disabled = true;
  ui.join.hidden = true;
  ui.leave.hidden = false;
  ui.leave.textContent = "Cancel";
  ui.leave.focus();

  try {
    const mic = new liveKit.LocalAudioTrack(verifiedTrack, microphoneConstraints(), true);
    if (activeCall !== call) {
      mic.stop();
      return;
    }
    call.mic = mic;
    void refreshDevices();
    const membership = recovery ?? await roomAction(invite ? "join" : "create", {
      language: ui["source-language"].value,
      ...(invite && { invite }),
    });
    call.membership = membership;
    if (activeCall !== call) {
      void roomAction(membership.role === "host" ? "end" : "leave", membershipData(call)).catch(() => {});
      return;
    }
    storeMembership(membership);
    history.replaceState(null, "", "/call");
    if (recovery) {
      const result = await roomAction("heartbeat", membershipData(call));
      if (result.status !== "open") throw new RequestError("This call has ended or expired.", 410);
      if (activeCall !== call) return;
    }
    const credentials = await post("/api/token", membershipData(call));
    if (activeCall !== call) return;
    attachRoomEvents(call);
    await call.room.connect(credentials.url, credentials.token);
    if (activeCall !== call) {
      await call.room.disconnect();
      return;
    }
    await call.room.localParticipant.publishTrack(mic, {
      source: liveKit.Track.Source.Microphone,
      audioPreset: liveKit.AudioPresets?.speech,
      dtx: true,
      red: true,
    });
    if (activeCall !== call) return;
    call.connected = true;
    reconcileAudio(call);
    showMediaUnlock(call);
    ui.diagnostics.hidden = false;
    call.diagnosticTimer = setInterval(() => updateDiagnostics(call), 500);
    call.heartbeat = setInterval(() => void heartbeat(call), (membership.heartbeatSeconds || 20) * 1000);
    pendingInvite = null;
    history.replaceState(null, "", "/call");
    document.body.setAttribute("data-in-call", "");
    ui["captions-panel"].hidden = false;
    ui["call-details"].hidden = false;
    ui["connection-quality"].textContent = "Checking";
    ui["speech-status"].textContent = "Starting";
    ui.mute.hidden = false;
    ui.leave.textContent = membership.role === "host" ? "End call" : "Leave call";
    setPage();
    showInvite(call);
    updateCallStatus(call);
    void publishLanguage(call);
    void setupSpeech(call, credentials.speech);
  } catch (error) {
    if (activeCall !== call) return;
    const message = error.status === 410
      ? "This invitation expired or the call has ended. Start a new call from the dashboard."
      : microphoneError(error);
    const terminal = [403, 410].includes(error.status);
    await endCall(message, terminal ? "none" : call.membership ? "recover" : "none", { retainInvite: !!invite && !terminal });
  }
}

async function endCall(message = "", action = "auto", { retainInvite = false } = {}) {
  const call = activeCall;
  if (!call) return;
  activeCall = null;
  if (action !== "recover") storeMembership(null);
  clearInterval(call.heartbeat);
  clearInterval(call.diagnosticTimer);
  ui.diagnostics.open = false;
  ui.diagnostics.hidden = true;
  ui["diagnostic-values"].replaceChildren();
  clearTimeout(call.speechRetry);
  stopMicrophoneTest();
  call.speech?.close();
  call.mic?.stop();
  void call.context?.close().catch(() => {});
  ui["remote-audio"].srcObject = null;
  ui["translated-audio"].srcObject = null;
  for (const attr of ["data-in-call", "data-guest-present"]) document.body.removeAttribute(attr);

  if (!retainInvite) {
    pendingInvite = null;
    if (action !== "recover" && !message) history.replaceState(null, "", "/");
  }
  ui.join.hidden = false;
  ui.mute.hidden = true;
  ui.mute.disabled = false;
  ui.mute.textContent = "Mute mic";
  ui.mute.setAttribute("aria-pressed", "false");
  ui.leave.hidden = true;
  ui.consent.checked = false;
  ui.consent.disabled = false;
  ui["microphone-device"].disabled = false;
  ui["captions-panel"].hidden = true;
  ui["caption-list"].replaceChildren();
  ui["call-details"].hidden = true;
  ui["invite-panel"].hidden = true;
  ui["invite-link"].value = "";
  ui["copy-status"].hidden = true;
  ui["enable-audio"].hidden = true;
  ui["remote-person"].removeAttribute("data-active");
  ui["guest-name"].textContent = "Guest";
  setPage(!!pendingInvite);
  updateLanguages();
  toggleJoin();
  ui.consent.focus();
  setStatus(action === "recover" ? "Ready to reconnect" : message ? "Call ended or unavailable" : "Ready to connect", "idle");
  if (action !== "recover" && message && !retainInvite) {
    inviteBlocked = true;
    ui["page-title"].textContent = "Call unavailable";
    ui.join.hidden = true;
    ui["return-dashboard"].hidden = false;
    toggleJoin();
  }
  showNotice(message);

  const membershipAction = action === "auto"
    ? (call.membership?.role === "host" ? "end" : "leave") : action;
  const request = call.membership && !["none", "recover"].includes(membershipAction)
    ? releaseMembership(call, membershipAction, !message || action === "auto") : Promise.resolve();
  await Promise.allSettled([request, call.room.disconnect()]);
}

async function releaseMembership(call, action, surfaceStatus) {
  try {
    const result = await roomAction(action, membershipData(call));
    if (surfaceStatus && !activeCall && result.mediaCleanupPending) {
      showNotice("The call session closed. The media connection is still being cleared.");
    }
  } catch (error) {
    if (!surfaceStatus || activeCall || [403, 410].includes(error.status)) return;
    showNotice("Your microphone is disconnected. The call service could not confirm that the room closed.");
  }
}

function stopMicrophoneTest() {
  const test = testMicrophone;
  testMicrophone = null;
  if (!test) return;
  clearTimeout(test.timer);
  cancelAnimationFrame(test.frame);
  test.stream?.getTracks().forEach((track) => track.stop());
  test.source?.disconnect();
  void test.context?.close().catch(() => {});
  ui["microphone-level"].value = 0;
  ui["test-microphone"].textContent = "Test microphone";
}

async function performMicrophoneTest() {
  if (testMicrophone) {
    stopMicrophoneTest();
    return;
  }
  if (!AudioContextClass || !navigator.mediaDevices?.getUserMedia) {
    ui["device-status"].textContent = "Microphone testing requires a supported browser and HTTPS.";
    return;
  }
  ui["test-microphone"].textContent = "Stop mic test";
  ui["device-status"].textContent = "Speak to check the signal meter.";
  const test = { context: new AudioContextClass() };
  testMicrophone = test;
  void test.context.resume().catch(() => {});
  try {
    const track = activeCall?.mic?.mediaStreamTrack;
    const stream = track ? new MediaStream([track])
      : await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints() });
    if (testMicrophone !== test) {
      if (!track) stream.getTracks().forEach((item) => item.stop());
      return;
    }
    if (!track) test.stream = stream;
    const source = test.context.createMediaStreamSource(stream);
    test.source = source;
    const analyzer = test.context.createAnalyser();
    source.connect(analyzer);
    const samples = new Uint8Array(analyzer.fftSize);
    const meter = () => {
      analyzer.getByteTimeDomainData(samples);
      let squares = 0;
      for (const sample of samples) squares += ((sample - 128) / 128) ** 2;
      ui["microphone-level"].value = Math.min(1, Math.sqrt(squares / samples.length) * 5);
      test.frame = requestAnimationFrame(meter);
    };
    meter();
    test.timer = setTimeout(() => {
      stopMicrophoneTest();
      ui["device-status"].textContent = "Microphone test complete.";
    }, 10_000);
    void refreshDevices();
  } catch (error) {
    if (testMicrophone !== test) return;
    stopMicrophoneTest();
    ui["device-status"].textContent = microphoneError(error);
  }
}

function speakerTestNotice(message) {
  ui["device-status"].textContent = message;
  if (ui["mic-dialog"].open) ui["mic-dialog-status"].textContent = message;
}

async function performSpeakerTest() {
  if (!AudioContextClass) {
    speakerTestNotice("Audio testing is unavailable in this browser.");
    return;
  }
  if (speakerTestContext) return;
  const context = new AudioContextClass();
  const audio = ui["speaker-test-audio"];
  speakerTestContext = context;
  ui["test-speaker"].disabled = true;
  try {
    await context.resume();
    const output = context.createMediaStreamDestination();
    audio.srcObject = output.stream;
    await applySpeaker(audio);
    const play = audio.play();
    const start = context.currentTime;
    const tone = context.createOscillator();
    const volume = context.createGain();
    tone.frequency.value = 520;
    volume.gain.setValueAtTime(0, start);
    volume.gain.linearRampToValueAtTime(0.16, start + 0.05);
    volume.gain.linearRampToValueAtTime(0, start + 0.48);
    tone.connect(volume).connect(output);
    tone.onended = () => {
      if (speakerTestContext !== context) return;
      audio.srcObject = null;
      void context.close();
      speakerTestContext = null;
      ui["test-speaker"].disabled = false;
      speakerTestNotice("Speaker test complete. If you heard no tone, check the selected output and volume.");
    };
    tone.start(start);
    tone.stop(start + 0.5);
    await play;
  } catch {
    audio.srcObject = null;
    void context.close().catch(() => {});
    speakerTestContext = null;
    ui["test-speaker"].disabled = false;
    speakerTestNotice("The selected speaker could not be played. Try the system default or allow playback.");
  }
}

async function performVoiceTest() {
  const voice = voices.find(({ id }) => id === ui.voice.value)
    ?? voices.find(({ language }) => language === activeTarget());
  if (!voice || ui["test-voice"].disabled) return;
  const audio = ui["voice-test-audio"];
  const status = ui["voice-status"];
  const button = ui["test-voice"];
  status.hidden = false;
  status.textContent = `Loading the ${voice.label} voice sample…`;
  button.disabled = true;
  const finish = (message) => {
    audio.onended = null;
    audio.onerror = null;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    button.disabled = false;
    status.textContent = message;
  };
  const unavailable = () => finish("The selected voice sample could not be played.");
  audio.onended = () => finish("Voice test complete.");
  audio.onerror = unavailable;
  try {
    const sample = defaultVoices.find(item => item.id === voice.id)
      || defaultVoices.find(item => item.language === voice.language);
    audio.src = `/voices/${encodeURIComponent(sample.id)}.wav`;
    await applySpeaker(audio);
    await audio.play();
    if (button.disabled) status.textContent = `Playing ${voice.label}.`;
  } catch {
    unavailable();
  }
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    for (const [kind, id, label] of [
      ["audioinput", "microphone-device", "microphone"],
      ["audiooutput", "speaker-device", "speaker"],
    ]) {
      const options = devices.filter((device) => device.kind === kind && device.deviceId
        && device.deviceId !== "default")
        .map((device, index) => ({ value: device.deviceId, label: device.label || `Device ${index + 1}` }));
      const select = ui[id];
      selectOptions(select, [{ value: "", label: `Default ${label}` }, ...options], select.value);
    }
  } catch {
    // Default devices remain available if device enumeration fails.
  }
}

function saveGlossary() {
  const lines = ui.glossary.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const terms = lines.map((line) => {
    const separator = line.indexOf("=");
    return separator > 0
      ? { source: line.slice(0, separator).trim(), target: line.slice(separator + 1).trim() }
      : { source: "", target: "" };
  });
  const unique = new Set(terms.map(({ source }) => source.toLocaleLowerCase()));
  if (terms.length > 20 || unique.size !== terms.length
    || terms.some(({ source, target }) => !source || !target || source.length > 80 || target.length > 80)) {
    ui["glossary-status"].textContent = "Use up to 20 unique source = translation pairs, up to 80 characters per term.";
    return;
  }
  glossary = terms;
  updateSpeech();
  ui["glossary-status"].textContent = terms.length
    ? `${terms.length} ${terms.length === 1 ? "term applied" : "terms applied"} to outgoing translations.`
    : "Glossary cleared.";
}

ui.join.addEventListener("click", () => void startCall());
ui.leave.addEventListener("click", () => {
  if (activeCall) {
    const message = activeCall.connected ? (activeCall.membership.role === "host" ? "You ended this call." : "You left this call.") : "";
    void endCall(message, "auto", { retainInvite: !activeCall.connected && !!pendingInvite });
  }
});
ui.consent.addEventListener("change", () => {
  if (!ui.consent.checked) closeMicGate();
  else { toggleJoin(); openMicGate(); }
});
ui["prepare-mic"].addEventListener("click", openMicGate);
ui["mic-request"].addEventListener("click", () => void requestMic());
ui["mic-speaker"].addEventListener("click", () => {
  ui["mic-dialog-status"].textContent = "Listen for the speaker test tone.";
  void performSpeakerTest();
});
ui["mic-confirm"].addEventListener("click", () => {
  if (!micGate?.verified || micGate.track.readyState !== "live") return;
  stopMicMeter(micGate);
  micGate.timeout = setTimeout(() => {
    closeMicGate();
    showNotice("Microphone check expired. Check the microphone again to join.", "audio");
  }, 90_000);
  ui["mic-dialog"].close();
  toggleJoin();
  ui.join.focus();
});
ui["mic-cancel"].addEventListener("click", closeMicGate);
ui["mic-dialog"].addEventListener("cancel", event => { event.preventDefault(); closeMicGate(); });

ui.mute.addEventListener("click", async () => {
  const call = activeCall;
  if (!call?.connected) return;
  ui.mute.disabled = true;
  try {
    if (call.muted) {
      await call.mic.unmute();
      if (activeCall !== call) return;
      call.muted = false;
      call.speech?.setMuted(false);
    } else {
      call.speech?.setMuted(true);
      await call.mic.mute();
      if (activeCall !== call) return;
      call.muted = true;
      call.speech?.setMuted(true);
    }
    ui.mute.textContent = call.muted ? "Unmute mic" : "Mute mic";
    ui.mute.setAttribute("aria-pressed", String(call.muted));
  } catch {
    if (activeCall === call) {
      call.speech?.setMuted(call.muted);
      showNotice("The microphone state could not be changed.", "audio");
    }
  } finally {
    if (activeCall === call) ui.mute.disabled = false;
  }
});

ui["source-language"].addEventListener("change", () => {
  if (activeCall?.membership) storeMembership(activeCall.membership);
  updateLanguages();
  updateSpeech();
  if (activeCall) void publishLanguage(activeCall);
});
ui["target-language"].addEventListener("change", () => {
  if (activeCall?.membership) storeMembership(activeCall.membership);
  activeCall?.speech?.clearAudio();
  updateLanguages();
  applyAudioMode();
  if (activeCall) void publishLanguage(activeCall);
});
ui["language-mode"].addEventListener("change", () => {
  updateLanguages();
  updateSpeech();
});
ui.voice.addEventListener("change", updateSpeech);
ui["audio-mode"].addEventListener("change", applyAudioMode);
ui["save-glossary"].addEventListener("click", saveGlossary);

ui["test-microphone"].addEventListener("click", () => void performMicrophoneTest());
ui["test-speaker"].addEventListener("click", () => void performSpeakerTest());
ui["test-voice"].addEventListener("click", () => void performVoiceTest());
ui["microphone-device"].addEventListener("change", () => { stopMicrophoneTest(); closeMicGate(); });
ui["speaker-device"].addEventListener("change", () => {
  void Promise.all([ui["remote-audio"], ui["translated-audio"]].map(applySpeaker)).catch(() => {
    ui["device-status"].textContent = "The selected speaker could not be opened.";
  });
});
navigator.mediaDevices?.addEventListener("devicechange", () => void refreshDevices());

ui["enable-audio"].addEventListener("click", () => {
  ui["enable-audio"].hidden = true;
  void activeCall?.room.startAudio().catch(() => { ui["enable-audio"].hidden = false; });
  void activeCall?.context?.resume().catch(() => { ui["enable-audio"].hidden = false; });
  applyAudioMode();
});

ui["copy-link"].addEventListener("click", async () => {
  const input = ui["invite-link"];
  const status = ui["copy-status"];
  try {
    await navigator.clipboard.writeText(input.value);
    status.textContent = "Invite link copied.";
  } catch {
    input.focus();
    input.select();
    status.textContent = "Link selected. Copy it using your browser.";
  }
  status.hidden = false;
});

window.addEventListener("pagehide", () => {
  closeMicGate();
  const call = activeCall;
  if (!call) return;
  activeCall = null;
  call.speech?.close();
  call.mic?.stop();
  void call.room.disconnect().catch(() => {});
});

async function checkInvitation() {
  const checkedHash = location.hash;
  const hash = new URLSearchParams(checkedHash.slice(1));
  const invite = hash.get("invite");
  if (location.pathname === "/call" && !invite) {
    try {
      const prior = JSON.parse(sessionStorage.getItem(recoveryKey));
      if (prior?.room && prior.session && ["host", "guest"].includes(prior.role)) {
        resumeMembership = prior;
        setPage();
        return;
      }
    } catch { /* Missing or malformed recovery information. */ }
  }
  const invitationRoute = location.pathname === "/call" || hash.has("room") || invite;
  if (!invitationRoute) return;
  if (!invitationPattern.test(invite ?? "")) {
    showInvalidInvite("This invitation is invalid or has expired.");
    return;
  }
  try {
    await roomAction("check", { invite });
    if (activeCall || location.hash !== checkedHash) return;
    pendingInvite = invite;
    resumeMembership = null;
    inviteBlocked = false;
    ui.join.hidden = false;
    ui["return-dashboard"].hidden = true;
    setPage(true);
    showNotice("");
    toggleJoin();
  } catch (error) {
    if (activeCall || location.hash !== checkedHash) return;
    showInvalidInvite([404, 410].includes(error.status)
      ? "This invitation expired or the call has ended. Start a new call from the dashboard."
      : "Couldn’t verify this invitation. Open it again when the call service is available.");
  }
}

function showInvalidInvite(message) {
  inviteBlocked = true;
  ui["page-title"].textContent = "Invitation unavailable";
  ui["room-status"].textContent = message;
  ui.join.hidden = true;
  ui["return-dashboard"].hidden = false;
  toggleJoin();
  showNotice(message);
}

window.addEventListener("hashchange", () => {
  if (!activeCall && new URLSearchParams(location.hash.slice(1)).has("invite")) void checkInvitation();
});

await checkInvitation();

try {
  const response = await fetch("/api/config", { cache: "no-store", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error("Call configuration is unavailable.");
  const data = await response.json();
  if (!Array.isArray(data.languages) || data.languages.length < 2) {
    throw new Error("Call languages are unavailable.");
  }
  config = data;
  languages = new Map(data.languages.map((language) => [language.code, language]));
  if (Array.isArray(data.voices)) {
    voices = data.voices;
    ui["save-glossary"].disabled = true;
    ui.glossary.disabled = true;
    ui["glossary-status"].textContent = "Glossary terms are available with the local speech worker.";
  }
  const options = data.languages.map(({ code, label }) => ({ value: code, label }));
  selectOptions(ui["source-language"], options, resumeMembership?.spoken ?? resumeMembership?.language ?? (pendingInvite ? "es" : "en"));
  selectOptions(ui["target-language"], options, resumeMembership?.listening ?? ui["source-language"].value);
  ui["source-language"].disabled = false;
  updateLanguages();
  toggleJoin();
  if (!window.isSecureContext) showNotice("Calls require HTTPS or localhost.");
  else if (!liveKit) showNotice("The call library could not load. Refresh and try again.");
  else if (config.liveKitReady === false) showNotice("The call service is unavailable in this deployment.");
  else if (config.speechReady === false && !noticeKind && ui.notice.hidden) {
    showNotice("Speech translation is unavailable in this deployment. Original-voice calls are available.", "speech");
  }
  if (typeof ui["remote-audio"].setSinkId !== "function") {
    ui["speaker-device"].disabled = true;
    ui["device-status"].textContent = "Speaker selection uses your system settings on this browser.";
  }
  void refreshDevices();
} catch (error) {
  setStatus("Service unavailable", "error");
  showNotice(error.message);
}
