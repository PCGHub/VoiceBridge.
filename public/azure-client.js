import { SpeechClient } from "./speech-client.js";

const frameBytes = 640;
const minSpeechFrames = 8;
const silenceFrames = 16;
const maxFrames = 245;
const prerollFrames = 6;
const topic = "voicebridge-azure-v1";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function audibleFrame(frame) {
  const view = new DataView(frame);
  let sum = 0;
  for (let i = 0; i < view.byteLength; i += 2) {
    const sample = view.getInt16(i, true);
    sum += sample * sample;
  }
  return Math.sqrt(sum / (view.byteLength / 2)) > 245;
}

function encodeFrames(frames) {
  const bytes = new Uint8Array(frames.length * frameBytes);
  frames.forEach((frame, index) => bytes.set(new Uint8Array(frame), index * frameBytes));
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(binary);
}

export class AzureClient extends SpeechClient {
  constructor(context, destination, events, { member, publish, hasPeer, onUnavailable }) {
    super(context, destination, events);
    Object.assign(this, { member, publish, hasPeer, onUnavailable });
    this.resetFrames();
  }

  connect(credentials, settings) {
    this.settings = settings;
    this.ready = true;
    this.onEvent({ type: "ready", speaker: credentials.speaker });
    this.onState("Ready");
  }

  update(settings) {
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
    if (!this.ready || this.closed || this.muted || !this.hasPeer()
      || this.nextAudioTime > this.context.currentTime) {
      this.resetFrames();
      return;
    }
    if (!(frame instanceof ArrayBuffer) || frame.byteLength !== frameBytes) return;
    const voiced = audibleFrame(frame);
    if (!this.frames.length && !voiced) {
      this.preroll.push(frame);
      if (this.preroll.length > prerollFrames) this.preroll.shift();
      return;
    }
    if (!this.frames.length) this.frames = this.preroll;
    this.frames.push(frame);
    if (voiced) this.voiced++;
    this.silent = voiced ? 0 : this.silent + 1;
    if (this.silent < silenceFrames && this.frames.length < maxFrames) return;

    if (this.voiced >= minSpeechFrames) {
      // Keep one queued phrase for normal pauses without accumulating stale speech.
      this.pending = { frames: this.frames, settings: this.settings };
      void this.run();
    }
    this.resetFrames();
  }

  async run() {
    if (this.request || !this.pending || this.closed || this.muted || !this.hasPeer()) return;
    const { frames, settings } = this.pending;
    this.pending = null;
    const controller = new AbortController();
    this.request = controller;
    const id = crypto.randomUUID();
    const timer = setTimeout(() => controller.abort(), 22_000);
    this.onState("Processing");
    try {
      const response = await fetch("/api/azure", {
        method: "POST", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...this.member, from: settings.from, to: settings.to,
          ...(settings.voice && { voice: settings.voice }), audio: encodeFrames(frames) }),
      });
      if (response.status === 429) {
        const result = await response.json();
        if (result.error?.includes("allowance")) this.disable(result.error);
        else this.onState("Busy · take turns speaking");
        return;
      }
      if (!response.ok || !response.body) throw new Error("Speech service unavailable");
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
              this.disable(event.code === "quota" ? "Azure speech is throttled. Original voice is active."
                : "Azure speech is unavailable. Original voice is active.");
              return;
            }
            if (["partial", "recognized", "translated"].includes(event.type)) {
              const caption = { ...event, speaker: this.member.speaker, id };
              this.onEvent(caption);
              const data = encoder.encode(JSON.stringify({ ...event, id }));
              if (data.byteLength <= 12000) await this.publish(data, topic);
            } else if (event.type === "audio") {
              const data = encoder.encode(JSON.stringify({ type: "audio", pcm: event.pcm }));
              if (data.byteLength <= 12000) await this.publish(data, topic);
            }
          }
          if (rest.length > 12000) throw new Error("Invalid speech response");
        }
        if (!controller.signal.aborted) this.onState("Ready");
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch {
      if (!controller.signal.aborted) {
        this.onState("Retrying");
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
    if (this.hasPeer()) {
      void this.publish(encoder.encode('{"type":"unavailable"}'), topic).catch(() => {});
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ready = false;
    // Recover on fresh speech after a cooling-off period; original audio stays enabled.
    this.retryTimer = setTimeout(() => {
      if (!this.closed) { this.ready = true; this.onState("Ready"); }
    }, 60_000);
  }

  receivePeer(bytes, speaker, receivedTopic) {
    if (this.closed || receivedTopic !== topic || bytes.byteLength > 12000) return;
    try {
      const event = JSON.parse(decoder.decode(bytes));
      if (event.type === "unavailable") {
        this.onUnavailable("Your guest’s translation is unavailable. Original voice is active.");
      } else if (event.type === "audio" && this.audible && typeof event.pcm === "string"
        && event.pcm.length <= 10924) {
        const raw = Uint8Array.from(atob(event.pcm), char => char.charCodeAt(0));
        this.audioRate = 24000;
        this.play(raw.buffer);
      } else if (["partial", "recognized", "translated"].includes(event.type) && /^[0-9a-f-]{36}$/.test(event.id)) {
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
