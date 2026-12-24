// phrases.js: cuts the microphone's sound into phrases by loudness. Pure logic, no audio API.
// push(samples, endMs) takes 16 kHz mono sound; endMs is the computer's clock at its last sample.

'use strict';

const RATE = 16000;
const FRAME = 480;          // 30 ms

const DEFAULTS = Object.freeze({
  overDb: 9,                // this much louder than the room counts as voice
  minDb: -62,               // and never quieter than this
  startFrames: 3,           // 90 ms of voice starts a phrase
  endFrames: 18,            // 540 ms without voice ends it
  minVoiced: 6,             // shorter than 180 ms of voice is a click, not a word
  leadFrames: 9,            // sound kept from before the start
  maxFrames: 200,           // 6 s: long talk is checked in pieces
});

class Phrases {
  constructor(onPhrase, opts = {}) { this.o = { ...DEFAULTS, ...opts }; this.onPhrase = onPhrase; this.reset(); }

  reset() { this.rest = new Float32Array(0); this.lead = []; this.cur = null; this.run = 0; this.room = -50; this.recent = []; this.level = 0; this.speaking = false; }

  push(samples, endMs) {
    const all = new Float32Array(this.rest.length + samples.length);
    all.set(this.rest); all.set(samples, this.rest.length);
    let at = 0;
    for (; at + FRAME <= all.length; at += FRAME) this._frame(all.slice(at, at + FRAME), endMs - ((all.length - at - FRAME) / RATE) * 1000);
    this.rest = all.slice(at);
  }

  _frame(f, endMs) {
    let e = 0;
    for (const v of f) e += v * v;
    const db = 10 * Math.log10(e / f.length + 1e-10), { o } = this;
    // the room = the quiet end of the last ~4 s, so a fan or a hum is not speech
    this.recent.push(db);
    if (this.recent.length > 130) this.recent.shift();
    this.room = [...this.recent].sort((a, b) => a - b)[Math.floor(this.recent.length * 0.15)];
    const voiced = db > Math.max(o.minDb, Math.min(this.room, -30) + o.overDb);
    this.level = voiced ? Math.max(0, Math.min(100, (db + 60) * 2)) : 0;
    if (!this.cur) {
      this.lead.push(f);
      if (this.lead.length > o.leadFrames + o.startFrames) this.lead.shift();
      this.run = voiced ? this.run + 1 : 0;
      if (this.run >= o.startFrames) { this.cur = { frames: this.lead, voiced: this.run, quiet: 0, lastVoice: endMs, firstVoice: endMs - this.run * 30 }; this.lead = []; this.run = 0; this.speaking = true; }
      return;
    }
    const c = this.cur;
    c.frames.push(f);
    if (voiced) { c.voiced++; c.quiet = 0; c.lastVoice = endMs; } else c.quiet++;
    if (c.quiet >= o.endFrames || c.frames.length >= o.maxFrames) this._end(endMs);
  }

  _end() {
    const c = this.cur;
    this.cur = null; this.speaking = false;
    if (c.voiced < this.o.minVoiced) return;
    const frames = c.frames.slice(0, c.frames.length - Math.max(0, c.quiet - 8)); // keep 240 ms of the ending
    const audio = new Float32Array(frames.length * FRAME);
    frames.forEach((f, i) => audio.set(f, i * FRAME));
    this.onPhrase({ audio, start: c.firstVoice, ms: c.lastVoice - c.firstVoice });
  }
}

module.exports = { Phrases, RATE, FRAME };
