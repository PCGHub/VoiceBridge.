import { SpeechClient } from "./speech-client.js";

const frameBytes = 640;
const minSpeechFrames = 8;
const shortPauseFrames = 12;
const longPauseFrames = 18;
const maxFrames = 245;
const prerollFrames = 6;
const topic = "voicebridge-azure-v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function frameLevel(frame) {
  const view = new DataView(frame);
  let sum = 0;
  for (let i = 0; i < view.byteLength; i += 2) {
    const sample = view.getInt16(i, true);
    sum += sample * sample;
  }
  return Math.sqrt(sum / (view.byteLength / 2));
}

async function encodeFrames(frames) {
  let bytes = new Uint8Array(frames.length * frameBytes);
  frames.forEach((frame, index) => bytes.set(new Uint8Array(frame), index * frameBytes));
  let encoding = "pcm";
  if (typeof CompressionStream === "function") {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
      const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
      if (compressed.length < bytes.length) {
        bytes = compressed;
        encoding = "gzip";
      }
    } catch { /* Raw PCM is supported on older browsers. */ }
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return { audio: btoa(binary), encoding };
}

export class AzureClient extends SpeechClient {
  constructor(context, destination, events, { member, publish, hasPeer, onUnavailable, acceptsLanguage, requestSpeech = null }) {
    super(context, destination, events);
    Object.assign(this, { member, publish, hasPeer, onUnavailable, acceptsLanguage, requestSpeech });
    this.diagnostics = {};
    this.noiseFloor = 80;
    this.resetFrames();
  }

  connect(credentials, settings) {
    this.settings = settings;
    this.ready = true;
    this.onEvent({ type: "ready", speaker: credentials.speaker });
    this.onState("Ready");
  }

  update(settings) {
    if (this.settings?.to !== settings.to) this.cancelInput();
    this.settings = settings;
    this.resetFrames();
  }

  setMuted(muted) {
    this.muted = muted;
    if (muted) this.cancelInput();
  }

  cancelInput() {
    this.resetFrames();
    this.pending = null;
    this.request?.abort();
  }

  resetFrames() {
    this.frames = [];
    this.preroll = [];
    this.voiced = 0;
    this.silent = 0;
  }

  sendPcm(frame) {
    if (!this.ready || this.closed || this.muted || !this.hasPeer()) {
      this.resetFrames();
      return;
    }
    if (!(frame instanceof ArrayBuffer) || frame.byteLength !== frameBytes) return;
    if (this.nextAudioTime > this.context.currentTime) {
      this.resetFrames();
      if (!this.playbackPaused) {
        this.playbackPaused = true;
        this.onState("Playback · wait to speak");
      }
      return;
    }
    if (this.playbackPaused) {
      this.playbackPaused = false;
      this.onState(this.request ? "Processing" : "Ready");
    }
    const level = frameLevel(frame);
    const voiced = level > Math.min(650, Math.max(160, this.noiseFloor * 2.6));
    if (!this.frames.length && !voiced) this.noiseFloor = 0.96 * this.noiseFloor + 0.04 * level;
    if (voiced) this.diagnostics.microphoneAt = performance.now();
    if (!this.frames.length && !voiced) {
      this.preroll.push(frame);
      if (this.preroll.length > prerollFrames) this.preroll.shift();
      return;
    }
    if (!this.frames.length) this.frames = this.preroll;
    this.frames.push(frame);
    if (voiced) this.voiced++;
    this.silent = voiced ? 0 : this.silent + 1;
    const pause = this.voiced < 32 ? longPauseFrames : shortPauseFrames;
    if (this.silent < pause && this.frames.length < maxFrames) return;

    if (this.voiced >= minSpeechFrames) {
      // Keep one queued phrase for normal pauses without accumulating stale speech.
      if (this.pending) {
        this.onState("Busy · pause between phrases");
        this.onEvent({ type: "error", message: "This phrase was not translated while the previous phrase was queued. Pause between turns; original audio remains available in Both voices mode." });
      } else {
        this.pending = { frames: this.frames, settings: this.settings, endedAt: this.diagnostics.microphoneAt };
        void this.run();
      }
    }
    this.resetFrames();
  }

  async run() {
    if (this.request || !this.pending || this.closed || this.muted || !this.hasPeer()) return;
    const { frames, settings, endedAt } = this.pending;
    this.pending = null;
    const controller = new AbortController();
    this.request = controller;
    const id = crypto.randomUUID();
    const timer = setTimeout(() => controller.abort(), 22_000);
    this.diagnostics.request = "Processing";
    this.diagnostics.error = null;
    for (const metric of ["recognition", "translation", "audio"]) this.diagnostics[metric] = null;
    const elapsed = () => `${Math.round(performance.now() - endedAt)} ms`;
    this.onState("Processing");
    try {
      const response = await (this.requestSpeech || fetch)("/api/azure", {
        method: "POST", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...this.member, from: settings.from, to: settings.to,
          ...(settings.voice && { voice: settings.voice }), ...(await encodeFrames(frames)) }),
      });
      if (response.status === 429) {
        this.diagnostics.request = "Throttled";
        this.diagnostics.error = "HTTP_429";
        const result = await response.json();
        if (result.error?.includes("allowance")) this.disable(result.error);
        else {
          this.signalUnavailable();
          this.onState("Busy · take turns speaking");
          this.onEvent({ type: "error", message: "That phrase was not translated because the shared speech slot was busy. Take turns speaking or use original audio." });
        }
        return;
      }
      if (!response.ok || !response.body) {
        this.diagnostics.error = `HTTP_${response.status}`;
        throw new Error("Speech service unavailable");
      }
      const reader = response.body.getReader();
      const streamDecoder = new TextDecoder();
      let rest = "";
      try {
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          rest += streamDecoder.decode(value, { stream: true });
          let newline;
          while ((newline = rest.indexOf("\n")) !== -1) {
            const line = rest.slice(0, newline);
            rest = rest.slice(newline + 1);
            if (line.length > 12000) throw new Error("Invalid speech response");
            const event = JSON.parse(line);
            if (controller.signal.aborted || !this.hasPeer()) return;
            if (event.type === "error") {
              this.diagnostics.error = event.code === "quota" ? "AZURE_QUOTA" : "AZURE_UNAVAILABLE";
              this.disable(event.code === "quota" ? "Azure speech is throttled. Original voice is active."
                : "Azure speech is unavailable. Original voice is active.");
              return;
            }
            if (["partial", "recognized", "translated"].includes(event.type)) {
              this.diagnostics.recognition ??= elapsed();
              if (event.from === "en" || event.from === "es") this.diagnostics.detected = event.from;
              if (event.type === "translated") this.diagnostics.translation = elapsed();
              const caption = { ...event, speaker: this.member.speaker, id };
              this.onEvent(caption);
              const data = encoder.encode(JSON.stringify({ ...event, id }));
              if (data.byteLength <= 12000) await this.publish(data, topic);
            } else if (event.type === "audio") {
              const data = encoder.encode(JSON.stringify({ type: "audio", id, to: settings.to, pcm: event.pcm }));
              if (data.byteLength <= 12000) await this.publish(data, topic);
            }
          }
          if (rest.length > 12000) throw new Error("Invalid speech response");
        }
        if (!controller.signal.aborted) {
          this.diagnostics.request = "Complete";
          this.onState("Ready");
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch {
      if (!controller.signal.aborted) {
        this.diagnostics.error ??= "TRANSPORT";
        this.diagnostics.request = "Failed";
        this.onState("Retrying");
        this.signalUnavailable();
        this.onUnavailable("A phrase could not be translated. Original voice is active. The next phrase will retry.");
      }
    } finally {
      clearTimeout(timer);
      this.request = null;
      if (!this.closed && this.ready) void this.run();
    }
  }

  disable(message) {
    this.cancelInput();
    this.onState("Unavailable");
    this.onUnavailable(message);
    this.signalUnavailable();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ready = false;
    // Recover on fresh speech after a cooling-off period; original audio stays enabled.
    this.retryTimer = setTimeout(() => {
      if (!this.closed) { this.ready = true; this.onState("Ready"); }
    }, 60_000);
  }

  signalUnavailable() {
    if (this.hasPeer()) {
      void this.publish(encoder.encode('{"type":"unavailable"}'), topic).catch(() => {});
    }
  }

  receivePeer(bytes, speaker, receivedTopic) {
    if (this.closed || receivedTopic !== topic || bytes.byteLength > 12000) return;
    try {
      const event = JSON.parse(decoder.decode(bytes));
      if (event.type === "unavailable") {
        this.onUnavailable("Your partner’s translation is unavailable. Original voice is active.");
      } else if (event.type === "audio" && /^[0-9a-f-]{36}$/.test(event.id) && this.acceptsLanguage(event.to) && this.audible && typeof event.pcm === "string"
        && event.pcm.length <= 10924) {
        const raw = Uint8Array.from(atob(event.pcm), char => char.charCodeAt(0));
        this.audioRate = 24000;
        if (this.peerTiming && this.peerTiming.id === event.id && !this.peerTiming.played) {
          this.peerTiming.played = true;
          const lead = Math.max(0.06, this.nextAudioTime - this.context.currentTime) * 1000;
          this.diagnostics.audio = `${Math.round(performance.now() - this.peerTiming.captionAt + lead)} ms`;
        }
        this.play(raw.buffer);
      } else if (["partial", "recognized", "translated"].includes(event.type) && /^[0-9a-f-]{36}$/.test(event.id)) {
        if (this.peerTiming?.id !== event.id) {
          this.peerTiming = { id: event.id, captionAt: performance.now(), played: false };
        }
        this.onEvent({ ...event, speaker });
      }
    } catch { /* Ignore invalid peer packets. */ }
  }

  close() {
    clearTimeout(this.retryTimer);
    this.cancelInput();
    super.close();
  }
}
