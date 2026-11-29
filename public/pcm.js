const targetRate = 16_000;
const frameSamples = 320;

// Box-filter downsampling keeps PCM frames stable across device sample rates.
export class PcmFrames {
  constructor(inputRate, emit) {
    this.samplesPerOutput = inputRate / targetRate;
    this.remaining = this.samplesPerOutput;
    this.sampleTotal = 0;
    this.frame = new ArrayBuffer(frameSamples * 2);
    this.view = new DataView(this.frame);
    this.offset = 0;
    this.emit = emit;
  }

  append(samples) {
    for (const sample of samples) {
      let weight = 1;
      while (weight > 0) {
        const portion = Math.min(weight, this.remaining);
        this.sampleTotal += sample * portion;
        this.remaining -= portion;
        weight -= portion;
        if (this.remaining < 1e-8) {
          this.write(this.sampleTotal / this.samplesPerOutput);
          this.remaining = this.samplesPerOutput;
          this.sampleTotal = 0;
        }
      }
    }
  }

  write(value) {
    const sample = Math.max(-1, Math.min(1, value));
    this.view.setInt16(this.offset, sample * (sample < 0 ? 32768 : 32767), true);
    this.offset += 2;
    if (this.offset !== this.frame.byteLength) return;
    this.emit(this.frame);
    this.frame = new ArrayBuffer(frameSamples * 2);
    this.view = new DataView(this.frame);
    this.offset = 0;
  }
}
