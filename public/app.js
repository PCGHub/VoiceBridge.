const ui = Object.fromEntries(
  [...document.querySelectorAll("[id]")].map((element) => [element.id, element]),
);
const SpeechRecognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
const liveKit = window.LivekitClient;
liveKit?.setLogLevel("warn");
const topic = "voicebridge";
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const roomPattern = /^[A-Za-z0-9_-]{43}$/;
const captionLimit = 600;
const translationLimit = 2000;

let configuration;
let languageByCode = new Map();
let activeCall = null;
let visibleRoom = readRoom();
let noticeKind = null;

function readRoom() {
  const room = new URLSearchParams(location.hash.slice(1)).get("room");
  return roomPattern.test(room ?? "") ? room : null;
}

function makeRoom() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function invitationUrl(room) {
  const url = new URL(location.origin + location.pathname);
  url.hash = new URLSearchParams({ room });
  return url.href;
}

function toggleJoin() {
  ui.join.disabled = !configuration || configuration.liveKitReady === false
    || !liveKit || !window.isSecureContext || !ui.consent.checked || !!activeCall;
}

function showInvite(room) {
  const url = room ? invitationUrl(room) : "";
  ui["invite-link"].value = url;
  ui["invite-link"].hidden = !url;
  ui["copy-link"].disabled = !url;
  ui["invite-description"].textContent = url
    ? "Anyone with this link can join while a spot is open. Share it privately."
    : "Start a call to get a link for one other person.";
  ui["copy-status"].hidden = true;
}

function setStatus(label, state) {
  const status = ui["connection-status"];
  status.dataset.state = state;
  ui["connection-label"].textContent = label;
  document.querySelector(".call-panel").toggleAttribute("data-live", state === "live");
}

function notice(message, kind = null) {
  ui.notice.textContent = message;
  ui.notice.hidden = !message;
  noticeKind = kind;
}

function labelFor(code) {
  return languageByCode.get(code)?.label ?? code;
}

function updateLanguages() {
  const source = ui["source-language"].value;
  ui["local-language"].textContent = labelFor(source);
  const guestLanguage = activeCall?.guestLanguage;
  ui["target-language"].disabled = !configuration || !!guestLanguage;
  if (guestLanguage) ui["target-language"].value = guestLanguage;
  ui["remote-language"].textContent = activeCall?.room?.remoteParticipants.size
    ? labelFor(guestLanguage ?? ui["target-language"].value)
    : "Awaiting guest";
}

function updateRoomStatus() {
  const call = activeCall;
  if (!call?.connected) return;
  const guestPresent = call.room.remoteParticipants.size > 0;
  ui["remote-person"].toggleAttribute("data-active", guestPresent);
  document.body.toggleAttribute("data-guest-present", guestPresent);
  setStatus(guestPresent ? "Connected" : "Waiting for guest", guestPresent ? "live" : "pending");
  ui["room-status"].textContent = guestPresent
    ? "Your guest is in the room."
    : "Share your invitation link to bring in one guest.";
  updateLanguages();
}

function renderCaption({ text, translation, from, to }, speaker) {
  const transcript = ui.transcript;
  const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 35;
  const line = document.createElement("li");
  line.className = "caption-line";

  const attribution = document.createElement("div");
  attribution.className = "caption-speaker";
  attribution.textContent = speaker;

  const pair = document.createElement("span");
  pair.className = "caption-pair";
  pair.textContent = `${labelFor(from)} → ${labelFor(to)}`;
  attribution.append(pair);

  const original = document.createElement("p");
  original.className = "caption-original";
  original.lang = from;
  original.textContent = text;

  const translated = document.createElement("p");
  translated.className = "caption-translation";
  translated.lang = to;
  translated.textContent = translation || "Translation unavailable";

  line.append(attribution, original, translated);
  ui["empty-captions"].hidden = true;
  const list = ui["caption-list"];
  list.append(line);
  while (list.children.length > 120) list.firstElementChild.remove();
  if (atBottom) transcript.scrollTop = transcript.scrollHeight;
}

async function post(path, body, signal) {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
    cache: "no-store",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = typeof data.error === "string" ? data.error : "The service is unavailable.";
    throw new Error(message);
  }
  return data;
}

async function publish(call, message) {
  if (activeCall !== call || !call.connected || !call.room.remoteParticipants.size) return;
  try {
    await call.room.localParticipant.publishData(
      encoder.encode(JSON.stringify(message)),
      { reliable: true, topic },
    );
  } catch {
    if (activeCall === call) notice("Couldn’t send updates to your guest. Rejoin if the problem continues.", "connection");
  }
}

function publishLanguage(call) {
  return publish(call, { type: "language", language: ui["source-language"].value });
}

function stopRecognition(call) {
  clearTimeout(call.recognitionTimer);
  const recognition = call.recognition;
  call.recognition = null;
  if (recognition) {
    recognition.onend = null;
    recognition.onerror = null;
    recognition.onresult = null;
    try {
      recognition.abort();
    } catch {
      // Some engines end recognition before the abort request is processed.
    }
  }
}

function canRecognize(call) {
  return !!SpeechRecognition && activeCall === call && call.connected
    && !call.muted && !call.recognitionBlocked && !call.speaking;
}

function queueRecognition(call, delay = 350) {
  clearTimeout(call.recognitionTimer);
  if (canRecognize(call)) {
    call.recognitionTimer = setTimeout(() => startRecognition(call), delay);
  }
}

function finishSpeech(call) {
  if (activeCall !== call) return;
  call.speaking = false;
  queueRecognition(call);
}

function speak(call, text, language) {
  if (!ui["translated-audio"].checked || !window.speechSynthesis || !window.SpeechSynthesisUtterance) return;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.lang = languageByCode.get(language)?.speechLocale ?? language;
  call.speaking = true;
  stopRecognition(call);
  call.speechCount += 1;
  const finish = () => {
    if (activeCall !== call || call.speechCount === 0) return;
    call.speechCount -= 1;
    if (call.speechCount === 0) finishSpeech(call);
  };
  utterance.onend = finish;
  utterance.onerror = finish;
  try {
    window.speechSynthesis.speak(utterance);
  } catch {
    finish();
  }
}

function splitCaption(transcript) {
  const segments = [];
  let remaining = transcript.trim();
  while (remaining.length > captionLimit) {
    const whitespace = remaining.lastIndexOf(" ", captionLimit);
    let boundary = whitespace > captionLimit / 2 ? whitespace : captionLimit;
    if (/[\uD800-\uDBFF]/u.test(remaining.charAt(boundary - 1))) boundary -= 1;
    segments.push(remaining.slice(0, boundary).trim());
    remaining = remaining.slice(boundary).trimStart();
  }
  if (remaining) segments.push(remaining);
  return segments;
}

async function translateAndShare(call, text, from, to) {
  let translation = "";
  try {
    const signal = AbortSignal.any([call.abort.signal, AbortSignal.timeout(25_000)]);
    const result = await post("/api/translate", { text, from, to }, signal);
    if (typeof result.translation !== "string" || !result.translation.trim()) {
      throw new Error("The translation service returned no text.");
    }
    translation = result.translation;
    if (activeCall === call && noticeKind === "translation") notice("");
  } catch (error) {
    if (activeCall !== call || call.abort.signal.aborted) return;
    notice(`Translation unavailable. ${error.message}`, "translation");
  }
  if (activeCall !== call) return;
  const caption = { type: "caption", text, translation, from, to };
  renderCaption(caption, "You");
  await publish(call, caption);
}

function startRecognition(call) {
  if (!canRecognize(call) || call.recognition) return;
  const source = ui["source-language"].value;
  const recognition = new SpeechRecognition();
  const startTime = performance.now();
  recognition.continuous = true;
  recognition.interimResults = false;
  recognition.lang = languageByCode.get(source).speechLocale;

  recognition.onresult = (event) => {
    if (!canRecognize(call)) return;
    const target = ui["target-language"].value;
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const segment = event.results[index];
      if (!segment.isFinal) continue;
      const transcript = segment[0]?.transcript;
      if (!transcript) continue;
      for (const text of splitCaption(transcript)) {
        call.translations = call.translations.then(() => {
          if (activeCall === call) return translateAndShare(call, text, source, target);
        });
      }
    }
  };
  recognition.onerror = (event) => {
    if (activeCall !== call || event.error === "no-speech" || event.error === "aborted") return;
    call.recognitionBlocked = true;
    notice("Browser speech recognition stopped. Check your browser permissions and connection, then mute and unmute to retry. Your original audio can still be heard.", "recognition");
  };
  recognition.onend = () => {
    if (call.recognition !== recognition) return;
    call.recognition = null;
    const delay = performance.now() - startTime < 1000 ? 1500 : 350;
    queueRecognition(call, delay);
  };
  call.recognition = recognition;
  try {
    recognition.start();
  } catch {
    call.recognition = null;
    call.recognitionBlocked = true;
    notice("Speech recognition could not start. Mute and unmute to retry. Original audio remains available.", "recognition");
  }
}

function receiveData(call, bytes, participant, receivedTopic) {
  if (activeCall !== call || receivedTopic !== topic || !participant || bytes.length > 16_384) return;
  let message;
  try {
    message = JSON.parse(decoder.decode(bytes));
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;
  if (message.type === "language" && languageByCode.has(message.language)) {
    const firstAnnouncement = !call.guestLanguage;
    call.guestLanguage = message.language;
    updateLanguages();
    if (firstAnnouncement) void publishLanguage(call);
  }
  if (message.type === "caption" && languageByCode.has(message.from)
    && languageByCode.has(message.to) && typeof message.text === "string"
    && message.text.trim() && message.text.length <= captionLimit
    && typeof message.translation === "string" && message.translation.length <= translationLimit) {
    renderCaption(message, "Guest");
    if (message.translation && message.to === ui["source-language"].value && message.from !== message.to) {
      speak(call, message.translation, message.to);
    }
  }
}

async function playOriginal() {
  if (!ui["remote-audio"].srcObject || !ui["original-audio"].checked) return;
  try {
    await ui["remote-audio"].play();
  } catch {
    notice("Your browser blocked incoming audio. Switch Original audio off and back on to allow playback.", "audio");
  }
}

function attachRoomEvents(call) {
  const { RoomEvent, Track } = liveKit;
  const room = call.room;
  room.on(RoomEvent.ParticipantConnected, () => {
    if (activeCall !== call) return;
    updateRoomStatus();
    void publishLanguage(call);
  });
  room.on(RoomEvent.ParticipantDisconnected, () => {
    if (activeCall !== call) return;
    call.guestLanguage = null;
    updateRoomStatus();
  });
  room.on(RoomEvent.TrackSubscribed, (track, publication) => {
    if (activeCall !== call || track.kind !== Track.Kind.Audio || publication.source !== Track.Source.Microphone) return;
    track.attach(ui["remote-audio"]);
    ui["remote-audio"].muted = !ui["original-audio"].checked;
    void playOriginal();
  });
  room.on(RoomEvent.TrackUnsubscribed, (track, publication) => {
    if (activeCall === call && publication.source === Track.Source.Microphone) {
      track.detach(ui["remote-audio"]);
    }
  });
  room.on(RoomEvent.DataReceived, (bytes, participant, _kind, receivedTopic) => {
    receiveData(call, bytes, participant, receivedTopic);
  });
  room.on(RoomEvent.Reconnecting, () => {
    if (activeCall === call) setStatus("Reconnecting", "pending");
  });
  room.on(RoomEvent.Reconnected, () => {
    if (activeCall !== call) return;
    updateRoomStatus();
    void publishLanguage(call);
  });
  room.on(RoomEvent.Disconnected, () => {
    if (activeCall === call && call.connected) {
      void endCall("Call disconnected. You can rejoin using the same invitation.", true);
    }
  });
}

function microphoneError(error) {
  if (error.name === "NotAllowedError" || error.name === "SecurityError") {
    return "Microphone access was denied. Allow it in your browser and try again.";
  }
  if (error.name === "NotFoundError" || error.name === "NotReadableError") {
    return "Your microphone is missing or already in use. Check your device and try again.";
  }
  return error.message || "Couldn’t start the call.";
}

async function startCall() {
  if (activeCall || ui.join.disabled) return;
  const roomId = visibleRoom ?? makeRoom();
  const call = {
    abort: new AbortController(),
    room: new liveKit.Room(),
    mic: null,
    muted: false,
    connected: false,
    guestLanguage: null,
    recognition: null,
    recognitionBlocked: false,
    recognitionTimer: null,
    translations: Promise.resolve(),
    speaking: false,
    speechCount: 0,
  };
  activeCall = call;
  notice("");
  setStatus("Connecting", "pending");
  ui["room-status"].textContent = "Connecting your microphone and call.";
  ui["caption-list"].replaceChildren();
  ui["empty-captions"].hidden = false;
  ui.consent.disabled = true;
  ui.join.hidden = true;
  ui.leave.hidden = false;
  ui.leave.textContent = "Cancel";
  ui.leave.focus();
  toggleJoin();

  try {
    const mic = await liveKit.createLocalAudioTrack({
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    });
    if (activeCall !== call) {
      mic.stop();
      return;
    }
    call.mic = mic;
    const credentials = await post("/api/token", { room: roomId }, call.abort.signal);
    if (activeCall !== call) return;
    attachRoomEvents(call);
    await call.room.connect(credentials.url, credentials.token);
    if (activeCall !== call) {
      await call.room.disconnect();
      return;
    }
    await call.room.localParticipant.publishTrack(mic, { source: liveKit.Track.Source.Microphone });
    if (activeCall !== call) return;
    call.connected = true;
    visibleRoom = roomId;
    showInvite(roomId);
    if (location.hash !== `#room=${roomId}`) history.replaceState(null, "", invitationUrl(roomId));
    document.body.setAttribute("data-in-call", "");
    ui.mute.hidden = false;
    ui.leave.textContent = "End call";
    updateRoomStatus();
    void publishLanguage(call);
    queueRecognition(call, 0);
  } catch (error) {
    if (activeCall === call) await endCall(microphoneError(error), true);
  }
}

async function endCall(message = "", failed = false) {
  const call = activeCall;
  if (!call) return;
  activeCall = null;
  document.body.removeAttribute("data-in-call");
  document.body.removeAttribute("data-guest-present");
  call.abort.abort();
  stopRecognition(call);
  window.speechSynthesis?.cancel();
  call.mic?.stop();
  ui["remote-audio"].srcObject = null;

  ui.join.hidden = false;
  ui.join.textContent = visibleRoom ? "Join call" : "Start call";
  ui.mute.hidden = true;
  ui.mute.textContent = "Mute mic";
  ui.mute.setAttribute("aria-pressed", "false");
  ui.leave.hidden = true;
  ui.consent.disabled = false;
  ui["remote-person"].removeAttribute("data-active");
  ui["room-status"].textContent = visibleRoom
    ? "Join this room to begin the conversation."
    : "Start a private room and send the invite link.";
  updateLanguages();
  toggleJoin();
  ui.join.focus();
  setStatus(failed ? "Connection interrupted" : "Ready to connect", failed ? "error" : "idle");
  notice(message);
  try {
    await call.room.disconnect();
  } catch {
    // Local audio has already been stopped.
  }
}

ui.join.addEventListener("click", () => void startCall());
ui.leave.addEventListener("click", () => void endCall());
ui.consent.addEventListener("change", toggleJoin);

ui.mute.addEventListener("click", async () => {
  const call = activeCall;
  if (!call?.mic || !call.connected) return;
  ui.mute.disabled = true;
  try {
    if (call.muted) {
      await call.mic.unmute();
      if (activeCall !== call) return;
      call.muted = false;
      call.recognitionBlocked = false;
      if (noticeKind === "recognition") notice("");
      queueRecognition(call, 0);
    } else {
      call.muted = true;
      stopRecognition(call);
      await call.mic.mute();
    }
    if (activeCall !== call) return;
    ui.mute.textContent = call.muted ? "Unmute mic" : "Mute mic";
    ui.mute.setAttribute("aria-pressed", String(call.muted));
  } catch {
    if (activeCall === call) notice("Couldn’t change the microphone state. Rejoin the call to retry.", "audio");
  } finally {
    ui.mute.disabled = false;
  }
});

ui["source-language"].addEventListener("change", () => {
  if (!activeCall?.guestLanguage && ui["target-language"].value === ui["source-language"].value) {
    const next = configuration.languages.find(({ code }) => code !== ui["source-language"].value);
    if (next) ui["target-language"].value = next.code;
  }
  updateLanguages();
  const call = activeCall;
  if (!call) return;
  stopRecognition(call);
  call.recognitionBlocked = false;
  if (noticeKind === "recognition") notice("");
  queueRecognition(call);
  void publishLanguage(call);
});

ui["target-language"].addEventListener("change", updateLanguages);
ui["original-audio"].addEventListener("change", () => {
  ui["remote-audio"].muted = !ui["original-audio"].checked;
  if (ui["original-audio"].checked) void playOriginal();
});
ui["translated-audio"].addEventListener("change", () => {
  if (!ui["translated-audio"].checked && activeCall) {
    activeCall.speechCount = 0;
    window.speechSynthesis?.cancel();
    finishSpeech(activeCall);
  }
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
  const call = activeCall;
  if (!call) return;
  call.mic?.stop();
  call.abort.abort();
  stopRecognition(call);
  window.speechSynthesis?.cancel();
  void call.room.disconnect().catch(() => {});
});

if (visibleRoom) {
  ui.join.textContent = "Join call";
  ui["room-status"].textContent = "You’ve been invited. Set your language and join the call.";
}
showInvite(visibleRoom);

if (!SpeechRecognition) {
  ui["speech-support"].textContent = "This browser can join calls and receive captions. Use desktop Chrome or Edge to send translated captions.";
}
if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
  ui["translated-audio"].disabled = true;
  ui["translated-audio"].checked = false;
}

try {
  const response = await fetch("/api/config", { cache: "no-store" });
  if (!response.ok) throw new Error("Call configuration is unavailable.");
  const data = await response.json();
  if (!Array.isArray(data.languages) || data.languages.length < 2) {
    throw new Error("Call languages are unavailable.");
  }
  configuration = data;
  languageByCode = new Map(data.languages.map((language) => [language.code, language]));
  for (const select of [ui["source-language"], ui["target-language"]]) {
    for (const { code, label } of data.languages) {
      const option = document.createElement("option");
      option.value = code;
      option.textContent = label;
      select.append(option);
    }
    select.disabled = false;
  }
  ui["source-language"].selectedIndex = visibleRoom ? 1 : 0;
  ui["target-language"].selectedIndex = visibleRoom ? 0 : 1;
  if (!window.isSecureContext) notice("Calls require HTTPS or localhost.");
  else if (!liveKit) notice("The call library failed to load. Refresh the page to retry.");
  else if (configuration.liveKitReady === false) notice("The call service is unavailable. This deployment requires LiveKit credentials.");
  updateLanguages();
  toggleJoin();
} catch (error) {
  setStatus("Service unavailable", "error");
  notice(error.message);
}
