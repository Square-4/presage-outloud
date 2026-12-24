// words.js: Speak mode. A card opens when the microphone heard the right answer AND the camera
// saw your lips moving while it was said. Someone else saying it, or a video playing, is not you.
// Pure logic, tested with node:test. All times in milliseconds of the computer's clock.

'use strict';

const WORDS = Object.freeze({
  minConfidence: 0.2,   // the deck's other answers and everyday words compete, so this can be low
  otherConfidence: 0.4, // only name another answer back to you when it is fairly sure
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

  // One phrase from the recognizer: { k: 'heard'|'unclear', start, ms, alts: [[cardId|'*', confidence, text]] }
  heard(msg, now) {
    const top = msg && msg.alts && msg.alts[0];
    if (!this.card || !top) return null;
    let end = msg.start + msg.ms;
    // The phrase ended about half a second ago; if the audio clock says otherwise, don't trust it.
    if (!(Math.abs(now - 600 - end) < 3000)) end = now - 600;
    const start = end - msg.ms;
    if (end < this.since) return null; // said before this card appeared
    const [id, conf, text] = top;
    if (id === this.card && conf >= this.o.minConfidence) { this.pending = { start, end, conf, text, at: now }; return null; }
    if (id !== '*' && id !== this.card && conf >= this.o.otherConfidence && msg.k === 'heard') return { type: 'other', text, conf };
    return { type: 'unclear', text: null, conf };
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
