// detector.js: turns SmartSpectra face metrics into two yes/no answers, "is the person
// speaking?" and "is the person smiling?". Pure logic with no DOM and no SDK import, so
// node:test can drive it with recorded or synthetic metric objects.
//
// Inputs are the decoded Metrics objects the SDK emits on 'metrics':
//   face.landmarks[]  { value: [{x,y}...468+], stable, timestamp }
//   face.talking[]    { detected, stable, timestamp }
//   face.expression[] { stable, timestamp, scores: [{ type, confidence 0-100 }] }
//
// Each landmark set is reduced the moment it arrives to two numbers (how open the inner
// lips are, how wide the mouth is, both in eye-distance units) and then dropped. Nothing
// here keeps raw landmarks.
//
// Why landmarks as well as face.talking: builders in this challenge published that
// face.talking alone flags only a small share of read-aloud frames and misses silent
// mouthing, while lip movement from landmarks catches both (Quiet Lectern and Rehearse
// write-ups). So "speaking" = fast lip movement OR the SDK's talking flag.

'use strict';

// MediaPipe face-mesh indices (the SDK's landmark model uses the canonical 468 layout).
const LM = Object.freeze({
  LIP_UPPER_IN: 13, LIP_LOWER_IN: 14,
  MOUTH_LEFT: 61, MOUTH_RIGHT: 291,
  EYE_OUTER_L: 33, EYE_OUTER_R: 263,
  MIN_POINTS: 300,
});

const HAPPY = 5; // ExpressionType.HAPPY

const DEFAULTS = Object.freeze({
  activityWindowS: 0.6,   // lip movement is averaged over this many seconds...
  activityMinSamples: 4,  // ...stretched (up to activityMaxWindowS) until it holds this many
  activityMaxWindowS: 1.6, // landmark sets, so a slow camera still gives a usable reading
  speakActivity: 0.15,    // eye-distances per second of lip movement that counts as speaking
                          // (a recorded speaker measured ~0.2 at 30 fps, a still face ~0.02;
                          // calibration replaces this with your own value)
  talkingHoldS: 0.5,      // a face.talking=true sample keeps "speaking" true this long
  smileHappy: 50,         // HAPPY confidence (0-100) that counts as smiling
  smileWidth: null,       // mouth-width ratio that counts as smiling (set by calibration)
  expressionStaleS: 2.0,  // fall back to mouth width if no expression arrived for this long
});

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function tsSeconds(ts) {
  if (ts == null) return null;
  if (typeof ts === 'number') return ts / 1e6;
  if (typeof ts === 'bigint') return Number(ts) / 1e6;
  if (typeof ts.toNumber === 'function') return ts.toNumber() / 1e6; // protobufjs Long
  const n = Number(ts);
  return Number.isFinite(n) ? n / 1e6 : null;
}

function pt(p) { return p && isNum(p.x) && isNum(p.y) ? p : null; }

// One landmark set -> { mouth, width } in eye-distance units, or null.
function mouthFeatures(points) {
  if (!Array.isArray(points) || points.length < LM.MIN_POINTS) return null;
  const l = pt(points[LM.EYE_OUTER_L]), r = pt(points[LM.EYE_OUTER_R]);
  const u = pt(points[LM.LIP_UPPER_IN]), d = pt(points[LM.LIP_LOWER_IN]);
  const ml = pt(points[LM.MOUTH_LEFT]), mr = pt(points[LM.MOUTH_RIGHT]);
  if (!l || !r || !u || !d) return null;
  const eye = Math.hypot(r.x - l.x, r.y - l.y);
  if (!(eye > 1e-6)) return null;
  const mouth = Math.hypot(d.x - u.x, d.y - u.y) / eye;
  const width = ml && mr ? Math.hypot(mr.x - ml.x, mr.y - ml.y) / eye : null;
  return { mouth, width };
}

function happyOf(expr) {
  const scores = expr && Array.isArray(expr.scores) ? expr.scores : null;
  if (!scores) return null;
  for (const s of scores) if (s && s.type === HAPPY && isNum(s.confidence)) return s.confidence;
  return null;
}

class SignalState {
  constructor(opts = {}) {
    this.opts = { ...DEFAULTS, ...opts };
    this.reset();
  }

  reset() {
    this.samples = [];          // recent { t, mouth, width } for the activity window
    this.activity = 0;          // lip movement, eye-distances per second
    this.mouth = null;          // latest inner-lip gap
    this.width = null;          // latest mouth width
    this.lastTalkingT = -Infinity;
    this.talkingFlag = false;
    this.happy = null;
    this.lastExprT = -Infinity;
    this.latestT = null;        // newest SDK timestamp seen (seconds)
    this.face = false;          // a usable landmark set arrived recently
    this.counts = { landmarks: 0, talking: 0, expressions: 0, packets: 0 };
  }

  setThresholds(t) { Object.assign(this.opts, t); }

  // Feed one decoded Metrics object. Returns true when anything was used.
  ingest(m) {
    if (!m || typeof m !== 'object') return false;
    const face = m.face || {};
    let used = false;
    this.counts.packets++;

    for (const s of face.landmarks || []) {
      const t = tsSeconds(s.timestamp);
      if (t == null) continue;
      const f = mouthFeatures(s.value);
      this._advance(t);
      if (!f) { this.face = false; continue; }
      this.counts.landmarks++;
      this.face = true;
      this.mouth = f.mouth;
      if (isNum(f.width)) this.width = f.width;
      this.samples.push({ t, mouth: f.mouth });
      used = true;
    }
    for (const s of face.talking || []) {
      const t = tsSeconds(s.timestamp);
      if (t == null) continue;
      this._advance(t);
      this.counts.talking++;
      this.talkingFlag = !!s.detected;
      if (s.detected) this.lastTalkingT = t;
      used = true;
    }
    for (const s of face.expression || []) {
      const t = tsSeconds(s.timestamp);
      const h = happyOf(s);
      if (t == null || h == null) continue;
      this._advance(t);
      this.counts.expressions++;
      this.happy = h;
      this.lastExprT = t;
      used = true;
    }
    if (used) this._recompute();
    return used;
  }

  _advance(t) { if (this.latestT == null || t > this.latestT) this.latestT = t; }

  _recompute() {
    const now = this.latestT;
    const win = this.opts.activityWindowS;
    // samples arrive in time order per packet; sort defensively if a packet was out of order
    this.samples.sort((a, b) => a.t - b.t);
    const { activityMinSamples: minN, activityMaxWindowS: maxWin } = this.opts;
    while (this.samples.length && this.samples[0].t < now - maxWin) this.samples.shift();
    while (this.samples.length > minN && this.samples[0].t < now - win) this.samples.shift();
    let travel = 0;
    for (let i = 1; i < this.samples.length; i++) travel += Math.abs(this.samples[i].mouth - this.samples[i - 1].mouth);
    const span = this.samples.length > 1 ? this.samples[this.samples.length - 1].t - this.samples[0].t : 0;
    this.activity = span > 0.15 ? travel / span : 0;
  }

  get expressionsLive() {
    return this.latestT != null && this.latestT - this.lastExprT <= this.opts.expressionStaleS;
  }

  get byLips() { return this.latestT != null && this.face && this.activity >= this.opts.speakActivity; }
  get byFlag() { return this.latestT != null && this.latestT - this.lastTalkingT <= this.opts.talkingHoldS; }
  get speaking() { return this.byLips || this.byFlag; }

  get smiling() {
    if (this.latestT == null || !this.face) return false;
    if (this.expressionsLive && isNum(this.happy)) return this.happy >= this.opts.smileHappy;
    if (isNum(this.opts.smileWidth) && isNum(this.width)) return this.width >= this.opts.smileWidth;
    return false;
  }

  // Snapshot used by calibration and the signal panel.
  snapshot() {
    return {
      t: this.latestT, face: this.face, activity: this.activity, mouth: this.mouth, width: this.width,
      talking: this.talkingFlag, happy: this.expressionsLive ? this.happy : null,
      speaking: this.speaking, byLips: this.byLips, byFlag: this.byFlag, smiling: this.smiling,
    };
  }
}

function median(values) {
  const v = values.filter(isNum).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = (v.length - 1) / 2;
  return (v[Math.floor(m)] + v[Math.ceil(m)]) / 2;
}

function quantile(values, q) {
  const v = values.filter(isNum).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.max(0, Math.round(q * (v.length - 1))))];
}

// Calibration: three short phases (quiet, count aloud, smile) give personal thresholds.
const PHASES = Object.freeze([
  { id: 'quiet', seconds: 4, say: 'Look at the screen, mouth relaxed and closed.' },
  { id: 'speak', seconds: 5, say: 'Count out loud from one to ten. Mouthing it silently works too.' },
  { id: 'smile', seconds: 3, say: 'Now give the camera a real smile.' },
]);

class Calibration {
  constructor() { this.data = { quiet: [], speak: [], smile: [] }; }

  add(phaseId, snap) { if (snap && snap.face && this.data[phaseId]) this.data[phaseId].push(snap); }

  result() {
    const q = this.data.quiet, s = this.data.speak, m = this.data.smile;
    const out = { ok: true, problems: [], thresholds: {}, stats: {} };
    if (q.length < 10 || s.length < 10) {
      out.ok = false;
      out.problems.push('face');
      return out;
    }
    const quietAct = quantile(q.map((x) => x.activity), 0.9);
    const speakAct = median(s.map((x) => x.activity));
    const talkRate = s.filter((x) => x.talking).length / s.length;
    out.stats = { quietAct, speakAct, talkRate };
    // Lip travel per second shrinks when the camera delivers fewer frames, so the margin is
    // small and the ratio does the work (measured: speech/quiet stays above 2x even at 4 fps).
    if (isNum(quietAct) && isNum(speakAct) && speakAct > quietAct * 1.6 && speakAct - quietAct > 0.03) {
      // 40% of the way from quiet to speaking, never below the quiet noise floor
      out.thresholds.speakActivity = Math.max(quietAct * 1.15, quietAct + 0.4 * (speakAct - quietAct));
    } else if (talkRate < 0.3) {
      out.ok = false;
      out.problems.push('lips');
    }

    // Self-check with the chosen threshold: how often counting reads as speech, and how
    // often sitting quietly would have been mistaken for it.
    const thr = out.thresholds.speakActivity != null ? out.thresholds.speakActivity : DEFAULTS.speakActivity;
    const hit = (x) => x.activity >= thr || x.talking;
    out.check = { speakHit: s.filter(hit).length / s.length, quietFalse: q.filter(hit).length / q.length };
    if (out.ok && out.check.speakHit < 0.5) { out.ok = false; out.problems.push('lips'); }

    if (m.length >= 5) {
      const qHappy = median(q.map((x) => x.happy));
      const mHappy = median(m.map((x) => x.happy));
      out.stats.qHappy = qHappy; out.stats.mHappy = mHappy;
      if (isNum(qHappy) && isNum(mHappy) && mHappy - qHappy >= 15) {
        out.thresholds.smileHappy = Math.min(70, Math.max(30, qHappy + 0.5 * (mHappy - qHappy)));
      }
      const qW = median(q.map((x) => x.width)), mW = median(m.map((x) => x.width));
      const sW = quantile(s.map((x) => x.width), 0.9);
      out.stats.qW = qW; out.stats.mW = mW; out.stats.sW = sW;
      if (isNum(qW) && isNum(mW) && mW > qW * 1.05) {
        // between neutral and smiling, and above how wide the mouth gets while counting
        out.thresholds.smileWidth = Math.max(qW + 0.5 * (mW - qW), isNum(sW) ? Math.min(sW, mW * 0.98) : 0);
      }
      if (out.thresholds.smileHappy == null && out.thresholds.smileWidth == null) out.problems.push('smile');
    } else {
      out.problems.push('smile');
    }
    return out;
  }
}

// One card's journey: ask -> speaking -> revealed -> got/again.
// Times are wall-clock seconds supplied by the caller; signals are booleans.
const FLOW = Object.freeze({
  speakToArmS: 0.5,      // this much speaking before we treat it as an answer
  quietToRevealS: 1.2,   // then this much quiet reveals the answer
  gradeWindowS: 6,       // smile within this long after the reveal, or it comes back later
  smileHoldS: 0.45,      // a smile has to last this long
  smileGraceS: 0.3,      // ignore smiles in the first moment after the reveal
});

class CardFlow {
  constructor(opts = {}) { this.o = { ...FLOW, ...opts }; this.begin(0); }

  begin(now) {
    this.state = 'ask';
    this.spoke = 0;              // seconds of speech while the answer was hidden
    this.spokenFirst = false;
    this.lastSpeech = null;
    this.revealedAt = null;
    this.smileSince = null;
    this.gradeClock = 0;         // seconds of the grade window used (pauses when the face is lost)
    this.result = null;
    this.lastNow = now;
  }

  // Returns an event name when something changed: 'armed' | 'revealed' | 'got' | 'again'.
  tick(now, sig) {
    const dt = Math.max(0, Math.min(0.5, now - this.lastNow));
    this.lastNow = now;
    const speaking = !!(sig && sig.speaking);
    const smiling = !!(sig && sig.smiling);
    const face = !(sig && sig.face === false);

    if (this.state === 'ask') {
      if (speaking) { this.spoke += dt; this.lastSpeech = now; }
      // stray blips (a cough, a lip lick) must not add up over a long think
      else if (this.lastSpeech != null && now - this.lastSpeech > 1.5) this.spoke = 0;
      if (this.spoke >= this.o.speakToArmS) { this.state = 'speaking'; return 'armed'; }
      return null;
    }
    if (this.state === 'speaking') {
      if (speaking) { this.spoke += dt; this.lastSpeech = now; }
      if (now - this.lastSpeech >= this.o.quietToRevealS) { this.spokenFirst = true; return this.reveal(now); }
      return null;
    }
    if (this.state === 'revealed') {
      if (face) this.gradeClock += dt;
      const sinceReveal = now - this.revealedAt;
      if (smiling && sinceReveal >= this.o.smileGraceS) {
        if (this.smileSince == null) this.smileSince = now;
        if (now - this.smileSince >= this.o.smileHoldS) return this.grade(true);
      } else {
        this.smileSince = null;
      }
      if (this.gradeClock >= this.o.gradeWindowS) return this.grade(false);
      return null;
    }
    return null;
  }

  reveal(now) {
    if (this.state !== 'ask' && this.state !== 'speaking') return null;
    this.state = 'revealed';
    this.revealedAt = now;
    this.gradeClock = 0;
    this.smileSince = null;
    return 'revealed';
  }

  grade(got) {
    if (this.state !== 'revealed') return null;
    this.state = got ? 'got' : 'again';
    this.result = got;
    return this.state;
  }

  // 0..1 progress of the smile hold, for the ring around the smile meter
  smileProgress(now) {
    if (this.state !== 'revealed' || this.smileSince == null) return 0;
    return Math.min(1, (now - this.smileSince) / this.o.smileHoldS);
  }

  gradeRemaining() {
    if (this.state !== 'revealed') return 0;
    return Math.max(0, this.o.gradeWindowS - this.gradeClock);
  }
}

module.exports = { LM, DEFAULTS, FLOW, PHASES, SignalState, Calibration, CardFlow, mouthFeatures, happyOf, tsSeconds, median, quantile };
