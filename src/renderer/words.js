// words.js: Speak mode. A card opens when the microphone heard the right answer AND the camera
// saw your lips moving while it was said. Someone else saying it, or a video playing, is not you.
// Pure logic, tested with node:test. All times in milliseconds of the computer's clock.

'use strict';

const WORDS = Object.freeze({
  lipShare: 0.35,       // lips moving (or the SDK's talking flag) for at least this share of the phrase
  burstMs: 1000,        // ...or the lips themselves (not the flag) for burstShare of any one second in it:
  burstShare: 0.35,     // room noise can stretch a phrase to 5 s around a one-second answer
  marginMs: 250,        // sound and picture never line up exactly
  waitLipsMs: 4000,     // camera readings can arrive late on a busy laptop
  keepLipsMs: 20000,
  soundOnly: false,     // the camera can't read these lips: go by the words alone (the screen says so)
});

class WordCheck {
  constructor(opts = {}) { this.o = { ...WORDS, ...opts }; this.lips = []; this.setCard(null, 0); }

  setCard(id, now) { this.card = id; this.since = now; this.pending = null; }

  // One camera reading: were the lips moving at time t? `moving` may come from the SDK's talking flag,
  // `byLips` only from the lip points.
  sawLips(t, moving, byLips = false) {
    this.lips.push({ t, moving: !!moving, byLips: !!byLips });
    while (this.lips.length && this.lips[0].t < t - this.o.keepLipsMs) this.lips.shift();
  }

  // One phrase from the word check (src/speech/matcher.js already decided whose words they are):
  // { k: 'heard', for: cardId, start, ms, alts: [[cardId | '*', fit, text]] }
  heard(msg, now) {
    const top = msg && msg.alts && msg.alts[0];
    if (!this.card || !top || (msg.for && msg.for !== this.card)) return null;
    let end = msg.start + msg.ms;
    // The phrase ended a moment ago (the check takes up to a few seconds on a busy laptop).
    if (!(now - end > -500 && now - end < 8000)) end = now - 900;
    const start = end - msg.ms;
    if (end < this.since) return null; // said before this card appeared
    const [id, conf, text] = top;
    if (id === this.card) { this.pending = { start, end, conf, text, at: now }; return null; }
    return { type: id === '*' ? 'unclear' : 'other', text, conf };
  }

  // Decides a matched phrase as soon as the camera readings for that moment are in.
  tick(now) {
    const p = this.pending;
    if (!p) return null;
    if (this.o.soundOnly) { this.pending = null; return { type: 'right', text: p.text, conf: p.conf, share: null }; }
    const newest = this.lips.length ? this.lips[this.lips.length - 1].t : -Infinity;
    if (newest < p.end && now - p.at < this.o.waitLipsMs) return null;
    this.pending = null;
    const seen = this.lips.filter((x) => x.t >= p.start - this.o.marginMs && x.t <= p.end + this.o.marginMs);
    const share = seen.length ? seen.filter((x) => x.moving).length / seen.length : null;
    const burst = this._burst(seen);
    const type = share == null ? 'nolips' : share >= this.o.lipShare || burst >= this.o.burstShare ? 'right' : 'notyou';
    return { type, text: p.text, conf: p.conf, share, burst };
  }

  // The largest share of lip movement within any one second of these readings.
  _burst(seen) {
    let best = 0;
    const last = seen.length ? seen[seen.length - 1].t : 0;
    for (let i = 0; i < seen.length; i++) {
      if (i && last - seen[i].t < this.o.burstMs * 0.8) break; // too little left to fill a second
      const w = seen.filter((x) => x.t >= seen[i].t && x.t < seen[i].t + this.o.burstMs);
      if (w.length >= 4) best = Math.max(best, w.filter((x) => x.byLips).length / w.length);
    }
    return best;
  }
}

module.exports = { WordCheck, WORDS };
