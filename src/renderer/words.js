// words.js: Speak mode. A card opens when the microphone heard the right answer AND the camera
// saw your lips moving while it was said. Someone else saying it, or a video playing, is not you.
// Pure logic, tested with node:test. All times in milliseconds of the computer's clock.

'use strict';

const WORDS = Object.freeze({
  lipShare: 0.35,       // lips moving (or the SDK's talking flag) for at least this share of the phrase
  marginMs: 250,        // sound and picture never line up exactly
  waitLipsMs: 4000,     // camera readings can arrive late on a busy laptop
  keepLipsMs: 20000,
  soundOnly: false,     // the camera can't read these lips: go by the words alone (the screen says so)
});

class WordCheck {
  constructor(opts = {}) { this.o = { ...WORDS, ...opts }; this.lips = []; this.setCard(null, 0); }

  setCard(id, now) { this.card = id; this.since = now; this.pending = null; }

  // One camera reading: were the lips moving at time t?
  sawLips(t, moving) {
    this.lips.push({ t, moving: !!moving });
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
    const type = share == null ? 'nolips' : share >= this.o.lipShare ? 'right' : 'notyou';
    return { type, text: p.text, conf: p.conf, share };
  }
}

module.exports = { WordCheck, WORDS };
