// Runs on the audio thread: collects 100 ms of sound, then hands it over.
registerProcessor('outloud-mic', class extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(1600); this.n = 0; }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (const v of ch) { this.buf[this.n++] = v; if (this.n === 1600) { this.port.postMessage(this.buf.slice()); this.n = 0; } }
    return true;
  }
});
