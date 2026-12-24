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
  // five upper/lower pairs along the inner lips. Averaging them cancels much of the jitter a
  // single pair picks up from webcam noise and head sway.
  LIP_PAIRS: Object.freeze([[13, 14], [81, 178], [82, 87], [312, 317], [311, 402]]),
  MOUTH_LEFT: 61, MOUTH_RIGHT: 291,
  EYE_OUTER_L: 33, EYE_OUTER_R: 263,
  MIN_POINTS: 300,
});

const HAPPY = 5; // ExpressionType.HAPPY

const DEFAULTS = Object.freeze({
  activityWindowS: 0.6,   // lip movement is averaged over this many seconds...
  activityMinSamples: 4,  // ...stretched (up to activityMaxWindowS) until it holds this many
  activityMaxWindowS: 1.6, // landmark sets, so a slow camera still gives a usable reading
  speakActivity: 0.1,     // eye-distances per second of lip movement that counts as speaking
                          // (a recorded speaker measured 0.2-0.4, a still face with webcam noise
                          // ~0.02; calibration replaces this with your own value)
  lipSmoothS: 0.08,       // smooths single-frame jitter out of the lip gap; syllables are slower
  talkingHoldS: 0.5,      // a face.talking=true sample keeps "speaking" true this long
  lipsCalibrated: false,  // true once calibration found a personal lip threshold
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
  let sum = 0, n = 0;
  for (const [a, b] of LM.LIP_PAIRS) {
    const pa = pt(points[a]), pb = pt(points[b]);
    if (pa && pb) { sum += Math.hypot(pb.x - pa.x, pb.y - pa.y); n++; }
  }
  const mouth = sum / n / eye;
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
    this.lastFaceT = -Infinity;
    this.stuckKey = null; this.stuckSince = null; // the tracker repeating one set of points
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
      // A live face never gives exactly the same numbers twice for long (webcam noise alone moves
      // them). The SDK can get stuck repeating its last points: that is not a face being seen.
      const key = `${f.mouth}|${f.width}`;
      if (key !== this.stuckKey) { this.stuckKey = key; this.stuckSince = t; }
      this.face = !this.stuck(t);
      if (this.face) this.lastFaceT = t;
      const last = this.samples[this.samples.length - 1];
      const dt = last ? t - last.t : Infinity;
      const keep = dt > 0 && dt < 1 ? Math.exp(-dt / this.opts.lipSmoothS) : 0;
      this.mouth = last ? f.mouth + (last.mouth - f.mouth) * keep : f.mouth;
      if (isNum(f.width)) this.width = f.width;
      this.samples.push({ t, mouth: this.mouth });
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
    // Other signals can keep arriving after the face points stop: don't trust an old face.
    if (this.latestT != null && this.latestT - this.lastFaceT > 1) this.face = false;
    if (used) this._recompute();
    return used;
  }

  stuck(t = this.latestT) { return this.stuckSince != null && t != null && t - this.stuckSince > 1; }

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
      lipsCalibrated: this.opts.lipsCalibrated, speakActivity: this.opts.speakActivity,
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
// Before calibrating: a wide-open mouth must show as at least this lip gap (closed is about 0.005,
// speech peaks at 0.05-0.14). A smudged lens or poor light flattens it, with no SDK warning.
const MOUTH_OPEN = 0.08;
const LEAD_S = 3; // a get-ready countdown before each step, so nobody is rushed
const PHASES = Object.freeze([
  { id: 'quiet', seconds: 4, next: 'relax, mouth closed, and just look at the screen',
    say: 'Look at the screen, mouth relaxed and closed.' },
  { id: 'speak', seconds: 6, next: 'count from one to ten, moving your lips clearly',
    say: 'Count from one to ten with clear lip movements. I watch, I don\'t listen: sound makes no difference.' },
  { id: 'smile', seconds: 4, next: 'give the camera a real smile',
    say: 'Now give the camera a real smile.' },
]);

// When calibration can't tell quiet from speaking, these work for most faces: relaxed mouths
// measured 0.02-0.05 and speech 0.14-0.4 on two different people.
const STANDARD = Object.freeze({ lipsCalibrated: true, speakActivity: 0.07, smileHappy: 35 });

const MOVED_WHILE_QUIET = 0.08; // eye-distances per second; a relaxed mouth measured 0.02-0.05

class Calibration {
  constructor() { this.data = { quiet: [], speak: [], smile: [] }; }

  add(phaseId, snap) { if (snap && snap.face && this.data[phaseId]) this.data[phaseId].push(snap); }

  // Did the counting show clear lip movement compared with the quiet part? `share` is how much of
  // it may be pauses: once the step was extended, most of its latest part has to be movement.
  sawLips(share = 0.75) {
    const q = quantile(this.data.quiet.map((x) => x.activity), 0.9), s = quantile(this.data.speak.map((x) => x.activity), share);
    return isNum(q) && isNum(s) && s > q * 1.6 && s - q > 0.03;
  }

  // Were the lips still during the quiet part?
  wasStill() { const q = quantile(this.data.quiet.map((x) => x.activity), 0.9); return !isNum(q) || q <= MOVED_WHILE_QUIET; }

  // A step was extended: only its latest part should count.
  keepFrom(id, t) { this.data[id] = this.data[id].filter((x) => !(x.at < t)); }

  result() {
    const q = this.data.quiet, s = this.data.speak, m = this.data.smile;
    const out = { ok: true, problems: [], thresholds: {}, stats: {} };
    if (q.length < 6 || s.length < 6) {
      out.ok = false;
      out.problems.push('face');
      return out;
    }
    const quietAct = quantile(q.map((x) => x.activity), 0.9);
    // the busier part of the counting: people pause between numbers, so a median can land in a pause
    const speakAct = quantile(s.map((x) => x.activity), 0.75);
    const talkRate = s.filter((x) => x.talking).length / s.length;
    out.stats = { quietAct, speakAct, talkRate };
    // Lip travel per second shrinks when the camera delivers fewer frames, so the margin is
    // small and the ratio does the work (measured: speech/quiet stays above 2x even at 4 fps).
    if (isNum(quietAct) && isNum(speakAct) && speakAct > quietAct * 1.6 && speakAct - quietAct > 0.03) {
      // part of the way from quiet to speaking, always clear of the quiet noise floor
      out.thresholds.lipsCalibrated = true;
      out.thresholds.speakActivity = Math.max(quietAct * 1.4, quietAct + 0.3 * (speakAct - quietAct));
    } else if (quietAct > MOVED_WHILE_QUIET) {
      // the lips were as busy in the quiet part as while counting: nothing to learn from
      out.ok = false;
      out.problems.push('moved');
    } else if (talkRate < 0.3) {
      out.ok = false;
      out.problems.push('lips');
    }

    // Self-check with the chosen threshold: how often counting reads as speech, and how
    // often sitting quietly would have been mistaken for it.
    const thr = out.thresholds.speakActivity != null ? out.thresholds.speakActivity : DEFAULTS.speakActivity;
    const hit = (x) => x.activity >= thr || x.talking;
    out.check = { speakHit: s.filter(hit).length / s.length, quietFalse: q.filter(hit).length / q.length };
    // With a personal lip threshold, pauses between numbers are fine; the flag alone must do better.
    if (out.ok && out.check.speakHit < (out.thresholds.lipsCalibrated ? 0.3 : 0.5)) { out.ok = false; out.problems.push('lips'); }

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
  cleanSpeechS: 0.9,     // lip movement this long before a smile shows is an answer, then a grin
  speakToArmS: 0.4,      // this much speaking before we treat it as an answer
  quietToRevealS: 1.8,   // then this much quiet reveals the answer (0.9 cut in on mid-answer pauses)
  // The lips and the SDK's talking flag are two witnesses. When only one still says "talking",
  // quiet time builds up at these slower rates, so one stuck signal delays the answer by a
  // couple of seconds instead of hiding it until you press Space.
  flagOnlyRate: 0.7,     // lips still, flag on
  lipsOnlyRate: 0.4,    // lips moving, flag off (only if the flag did fire for this answer)
  smileHint: 20,         // HAPPY at or above this (0-100): the mouth is smiling, not answering
  clearShare: 1.5,       // an answer has to reach this many times the speaking threshold once
  peakShare: 0.35,       // lips count as still below this share of this answer's own peak
  gradeWindowS: 12,      // smile within this long after the reveal, or it comes back later
  smileHoldS: 0.7,      // a smile has to last this long
  smileGraceS: 0.3,      // ignore smiles in the first moment after the reveal
});

class CardFlow {
  constructor(opts = {}) { this.o = { ...FLOW, ...opts }; this.begin(0); }

  begin(now) {
    this.state = 'ask';
    this.spoke = 0;              // seconds of speech while the answer was hidden
    this.spokenFirst = false;
    this.lastSpeech = null;
    this.quiet = 0;              // seconds of quiet since the last clear speech
    this.cleanSpeech = 0;        // seconds of lip movement before any smile showed
    this.peak = 0;               // strongest lip movement in this answer
    this.flagSeen = false;       // did the talking flag fire during this answer?
    this.flagStale = true;       // flag still on from before this card: not an answer yet
    this.revealedAt = null;
    this.smileSince = null;
    this.smileFresh = false;     // a smile only counts if it began after the reveal
    this.gradeClock = 0;         // seconds of the grade window used (pauses when the face is lost)
    this.result = null;
    this.lastNow = now;
    this.heard = false;          // Speak mode: the right answer was heard from your lips
    this.heardFor = 0; this.calm = 0;
  }

  // Returns an event name when something changed: 'armed' | 'revealed' | 'smiled' | 'unheard' | 'got' | 'again'.
  // With needWords (Speak mode) moving lips alone never open a card: `heard` must be set.
  tick(now, sig) {
    if (now < this.lastNow) return null; // measured before this card (or this answer) appeared
    const dt = Math.min(0.5, now - this.lastNow);
    this.lastNow = now;
    let speaking = !!(sig && sig.speaking);
    if (sig && sig.lipsCalibrated) {
      if (!sig.byFlag) this.flagStale = false;
      if (this.state === 'ask' && this.flagStale && !sig.byLips) speaking = false;
      // A smile moves the lips as much as a word does. Smiling lips don't count as an answer
      // unless the talking flag agrees that you are speaking.
      if (this.state === 'ask' && sig.happy != null && sig.happy >= this.o.smileHint && !sig.talking) { speaking = false; this.spoke = 0; }
    }
    const smiling = !!(sig && sig.smiling) && (!this.o.needWords || this.heard); // a smile can't vouch for unheard words
    const face = !(sig && sig.face === false);

    if (this.o.needWords && this.heard && (this.state === 'ask' || this.state === 'speaking')) {
      // The right words are in. Open once the lips rest, so a longer answer can be finished.
      this.heardFor += dt;
      this.calm = this.track(sig, speaking) === 0 ? 0 : this.calm + dt;
      if (this.calm >= 0.5 || this.heardFor >= 2.5) { this.spokenFirst = true; return this.reveal(now); }
      return null;
    }

    if (this.state === 'ask') {
      if (speaking) { this.spoke += dt; this.lastSpeech = now; }
      // stray blips (a cough, a lip lick) must not add up over a long think
      else if (this.lastSpeech != null && now - this.lastSpeech > 1.5) this.spoke = 0;
      this.track(sig, speaking);
      // Small fidgets hover just over the threshold; an answer clearly passes it, or the flag fires.
      const clear = !sig || !sig.lipsCalibrated || this.flagSeen || this.peak >= this.o.clearShare * sig.speakActivity;
      if (clear && this.spoke >= this.o.speakToArmS) { this.cleanSpeech = this.spoke; this.quiet = 0; this.state = 'speaking'; return 'armed'; }
      return null;
    }
    if (this.state === 'speaking') {
      if (speaking) { this.spoke += dt; this.lastSpeech = now; }
      const rate = this.track(sig, speaking);
      this.quiet = rate === 0 ? 0 : this.quiet + dt * rate;
      if (sig && sig.lipsCalibrated && !this.flagSeen && sig.happy != null && sig.happy >= this.o.smileHint && this.cleanSpeech < this.o.cleanSpeechS) {
        // It began as lip movement and turned out to be a smile: back to waiting for an answer.
        this.state = 'ask'; this.spoke = 0; this.quiet = 0; this.cleanSpeech = 0;
        return 'smiled';
      }
      if (speaking) this.cleanSpeech += dt;
      if (this.quiet >= this.o.quietToRevealS && this.o.needWords) {
        this.state = 'ask'; this.spoke = 0; this.quiet = 0; this.cleanSpeech = 0; this.flagStale = true; // you may try again
        return 'unheard';
      }
      if (this.quiet >= this.o.quietToRevealS) { this.spokenFirst = true; return this.reveal(now); }
      return null;
    }
    if (this.state === 'revealed') {
      if (face) this.gradeClock += dt;
      const sinceReveal = now - this.revealedAt;
      if (!smiling) this.smileFresh = true;
      if (smiling && this.smileFresh && sinceReveal >= this.o.smileGraceS) {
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

  // How fast quiet time builds right now: 0 = clearly talking, 1 = clearly quiet.
  track(sig, speaking) {
    if (!speaking && this.state === 'ask') { this.peak = 0; this.flagSeen = false; return 1; }
    // Without a personal lip threshold (or in tests) there is one combined signal.
    if (!sig || !sig.lipsCalibrated) return speaking ? 0 : 1;
    this.peak = Math.max(this.peak, sig.activity);
    if (sig.talking || (sig.byFlag && !this.flagStale)) this.flagSeen = true; // byFlag also catches a single blink
    const lips = sig.activity >= Math.max(sig.speakActivity, this.o.peakShare * this.peak);
    const flag = !!sig.talking;
    if (lips) {
      // Clear new movement is more of the answer even when the flag misses it (unless it's a smile).
      const more = sig.activity >= this.o.clearShare * sig.speakActivity && !(sig.happy >= this.o.smileHint);
      return flag || !this.flagSeen || more ? 0 : this.o.lipsOnlyRate;
    }
    return flag ? this.o.flagOnlyRate : 1;
  }

  reveal(now) {
    if (this.state !== 'ask' && this.state !== 'speaking') return null;
    this.state = 'revealed';
    this.revealedAt = now;
    this.gradeClock = 0;
    this.smileSince = null;
    this.smileFresh = false;
    this.lastNow = Math.max(this.lastNow, now);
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

module.exports = { MOUTH_OPEN, STANDARD, LEAD_S, LM, DEFAULTS, FLOW, PHASES, SignalState, Calibration, CardFlow, mouthFeatures, happyOf, tsSeconds, median, quantile };
