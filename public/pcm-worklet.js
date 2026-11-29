import { PcmFrames } from "./pcm.js";

class VoiceBridgeCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frames = new PcmFrames(sampleRate, (frame) => this.port.postMessage(frame, [frame]));
  }

  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) this.frames.append(channel);
    return true;
  }
}

registerProcessor("voicebridge-capture", VoiceBridgeCapture);
