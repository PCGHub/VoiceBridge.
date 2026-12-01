import { PcmFrames } from "./pcm.js";

const maxSocketBuffer = 96 * 1024;
const audioLead = 0.06;
const maxAudioAhead = 30;

export class SpeechClient {
  constructor(context, destination, { onEvent, onState, onReconnect, acceptsLanguage = () => true }) {
    this.context = context;
    this.destination = destination;
    this.onEvent = onEvent;
    this.onState = onState;
    this.onReconnect = onReconnect;
    this.acceptsLanguage = acceptsLanguage;
    this.audioSources = new Set();
    this.closed = false;
    this.muted = false;
    this.ready = false;
    this.audible = true;
    this.nextAudioTime = 0;
  }

  async capture(track) {
    const stream = new MediaStream([track]);
    this.input = this.context.createMediaStreamSource(stream);
    this.silence = this.context.createGain();
    this.silence.gain.value = 0;
    this.silence.connect(this.context.destination);

    if (this.context.audioWorklet) {
      try {
        await this.context.audioWorklet.addModule("/pcm-worklet.js");
        if (this.closed) return;
        this.processor = new AudioWorkletNode(this.context, "voicebridge-capture");
        this.processor.port.onmessage = ({ data }) => this.sendPcm(data);
      } catch {
        // ScriptProcessor provides capture where AudioWorklet is unavailable.
      }
    }
    if (!this.processor && !this.closed) {
      const frames = new PcmFrames(this.context.sampleRate, (frame) => this.sendPcm(frame));
      this.processor = this.context.createScriptProcessor(1024, 1, 1);
      this.processor.onaudioprocess = (event) => frames.append(event.inputBuffer.getChannelData(0));
    }
    if (this.closed) return;
    this.input.connect(this.processor);
    this.processor.connect(this.silence);
  }

  connect(credentials, settings) {
    if (this.closed) return;
    this.ready = false;
    this.audioRate = 0;
    this.congested = false;
    this.settings = settings;
    this.onState("Connecting");
    const socket = new WebSocket(credentials.url);
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.addEventListener("open", () => {
      if (this.closed || this.socket !== socket) return;
      this.initialSettings = this.settings;
      socket.send(JSON.stringify({ type: "configure", token: credentials.token, ...this.initialSettings }));
    });
    socket.addEventListener("message", ({ data }) => {
      if (!this.closed && this.socket === socket) this.receive(data);
    });
    socket.addEventListener("close", () => {
      if (this.closed || this.socket !== socket) return;
      this.ready = false;
      clearTimeout(this.connectionTimer);
      this.onState("Reconnecting");
      this.onReconnect();
    });
    this.connectionTimer = setTimeout(() => {
      if (this.socket === socket && !this.ready) socket.close();
    }, 12_000);
  }

  update(settings) {
    this.settings = settings;
    this.sendControl({ type: "configure", ...settings });
  }

  setMuted(muted) {
    if (muted && !this.muted) this.sendControl({ type: "flush" });
    this.muted = muted;
  }

  setAudible(audible) {
    this.audible = audible;
    if (!audible) this.clearAudio();
  }

  sendPcm(frame) {
    if (!this.ready || this.muted || this.socket.readyState !== WebSocket.OPEN) return;
    const congested = this.socket.bufferedAmount > maxSocketBuffer;
    if (congested !== this.congested) {
      this.congested = congested;
      this.onState(congested ? "Network slow" : "Ready");
    }
    if (!congested) this.socket.send(frame);
  }

  sendControl(message) {
    if (this.ready && this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  receive(message) {
    if (message instanceof ArrayBuffer) {
      if (this.audioRate && this.audible && (!this.audioLanguage || this.acceptsLanguage(this.audioLanguage))) this.play(message);
      return;
    }
    let event;
    try {
      event = JSON.parse(message);
    } catch {
      return;
    }
    if (!event || typeof event !== "object") return;
    switch (event.type) {
      case "ready":
        clearTimeout(this.connectionTimer);
        this.ready = true;
        this.onState("Ready");
        if (this.initialSettings !== this.settings) this.update(this.settings);
        break;
      case "audio-start": {
        this.audioLanguage = event.to;
        const encoding = event.encoding ?? "pcm_s16le";
        this.audioRate = encoding === "pcm_s16le" && Number.isInteger(event.sampleRate)
          && event.sampleRate >= 8000 && event.sampleRate <= 48000
          ? event.sampleRate : 0;
        break;
      }
      case "audio-end":
        this.audioRate = 0;
        break;
    }
    this.onEvent(event);
  }

  play(bytes) {
    if (bytes.byteLength < 2 || bytes.byteLength > 256 * 1024) return;
    const start = Math.max(this.context.currentTime + audioLead, this.nextAudioTime);
    if (start - this.context.currentTime > maxAudioAhead) return;
    const view = new DataView(bytes);
    const length = Math.floor(bytes.byteLength / 2);
    const buffer = this.context.createBuffer(1, length, this.audioRate);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < length; index += 1) {
      samples[index] = view.getInt16(index * 2, true) / 32768;
    }

    const source = this.context.createBufferSource();
    source.buffer = buffer;
    source.connect(this.destination);
    source.onended = () => {
      source.disconnect();
      this.audioSources.delete(source);
    };
    this.audioSources.add(source);
    source.start(start);
    this.nextAudioTime = start + buffer.duration;
  }

  clearAudio() {
    for (const source of this.audioSources) source.stop();
    this.audioSources.clear();
    this.nextAudioTime = 0;
  }

  close() {
    this.closed = true;
    this.ready = false;
    clearTimeout(this.connectionTimer);
    this.socket?.close();
    if (this.processor?.port) this.processor.port.onmessage = null;
    if (this.processor) this.processor.disconnect();
    this.input?.disconnect();
    this.silence?.disconnect();
    this.clearAudio();
  }
}
