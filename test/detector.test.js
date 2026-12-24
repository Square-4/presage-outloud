const test = require('node:test');
const assert = require('node:assert');
const { STANDARD, SignalState, Calibration, CardFlow, mouthFeatures, LM, FLOW } = require('../src/renderer/detector');

// synthetic landmark set: eye distance 0.16, lip gap and mouth width in eye-distance units
function points(gap, width = 0.5) {
  const p = new Array(468).fill({ x: 0.5, y: 0.5 });
  p[33] = { x: 0.42, y: 0.4 }; p[263] = { x: 0.58, y: 0.4 };
  for (const [u, d] of LM.LIP_PAIRS) { p[u] = { x: 0.5, y: 0.6 - (gap * 0.16) / 2 }; p[d] = { x: 0.5, y: 0.6 + (gap * 0.16) / 2 }; }
  p[61] = { x: 0.5 - (width * 0.16) / 2, y: 0.6 }; p[291] = { x: 0.5 + (width * 0.16) / 2, y: 0.6 };
  return p;
}
const us = (s) => Math.round(s * 1e6);
function packet(t0, n, gapFn, extra = {}) {
  const landmarks = [];
  for (let i = 0; i < n; i++) { const t = t0 + i / 30; landmarks.push({ value: points(gapFn(t), extra.width), timestamp: us(t) }); }
  const face = { landmarks };
  if (extra.happy != null) face.expression = [{ timestamp: us(t0 + n / 30), scores: [{ type: 5, confidence: extra.happy }] }];
  if (extra.talking != null) face.talking = [{ detected: extra.talking, timestamp: us(t0 + n / 30) }];
  return { face };
}
const quietGap = (t) => 0.01 + 0.0004 * Math.sin(t * 40); // a real face is never perfectly still
const speechGap = (t) => 0.02 + 0.12 * Math.abs(Math.sin(t * Math.PI * 4));

test('mouth features are scale free', () => {
  const f = mouthFeatures(points(0.2, 0.6));
  assert.ok(Math.abs(f.mouth - 0.2) < 1e-9);
  assert.ok(Math.abs(f.width - 0.6) < 1e-9);
  assert.equal(mouthFeatures([{ x: 0, y: 0 }]), null);
});

test('quiet face is not speaking, moving lips are', () => {
  const s = new SignalState();
  for (let k = 0; k < 10; k++) s.ingest(packet(k * 0.1, 3, quietGap));
  assert.equal(s.speaking, false);
  for (let k = 10; k < 20; k++) s.ingest(packet(k * 0.1, 3, speechGap));
  assert.equal(s.speaking, true);
  for (let k = 20; k < 30; k++) s.ingest(packet(k * 0.1, 3, quietGap));
  assert.equal(s.speaking, false);
});

test('the SDK talking flag alone also counts as speaking, briefly', () => {
  const s = new SignalState();
  s.ingest(packet(0, 3, quietGap, { talking: true }));
  assert.equal(s.speaking, true);
  s.ingest(packet(1.0, 3, quietGap, { talking: false }));
  assert.equal(s.speaking, false);
});

test('smile from HAPPY, with mouth-width fallback when expressions stop', () => {
  const s = new SignalState({ smileWidth: 0.56 });
  s.ingest(packet(0, 3, quietGap, { happy: 80, width: 0.5 }));
  assert.equal(s.smiling, true);
  s.ingest(packet(0.2, 3, quietGap, { happy: 10, width: 0.5 }));
  assert.equal(s.smiling, false);
  s.ingest(packet(5, 3, quietGap, { width: 0.6 })); // no expression for 5 s: width decides
  assert.equal(s.smiling, true);
});

test('calibration finds a speaking threshold between quiet and speech', () => {
  const s = new SignalState();
  const c = new Calibration();
  let t = 0;
  for (; t < 4; t += 0.1) { s.ingest(packet(t, 3, quietGap, { happy: 8, width: 0.5 })); c.add('quiet', s.snapshot()); }
  for (; t < 9; t += 0.1) { s.ingest(packet(t, 3, speechGap, { happy: 10, width: 0.52 })); c.add('speak', s.snapshot()); }
  for (; t < 12; t += 0.1) { s.ingest(packet(t, 3, quietGap, { happy: 85, width: 0.62 })); c.add('smile', s.snapshot()); }
  const r = c.result();
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.thresholds.speakActivity > r.stats.quietAct && r.thresholds.speakActivity < r.stats.speakAct);
  assert.ok(r.thresholds.smileHappy > 8 && r.thresholds.smileHappy < 85);
  assert.ok(r.thresholds.smileWidth > 0.5 && r.thresholds.smileWidth < 0.62);
  assert.deepEqual(r.problems, []);
});

test('calibration reports when lips never moved', () => {
  const s = new SignalState();
  const c = new Calibration();
  for (let t = 0; t < 9; t += 0.1) { s.ingest(packet(t, 3, quietGap)); c.add(t < 4 ? 'quiet' : 'speak', s.snapshot()); }
  const r = c.result();
  assert.equal(r.ok, false);
  assert.ok(r.problems.includes('lips'));
});

function run(flow, from, to, sig, dt = 1 / 60) {
  const events = [];
  for (let t = from; t < to; t += dt) { const e = flow.tick(t, sig); if (e) events.push([e, +t.toFixed(2)]); }
  return events;
}

test('card flow: speak, go quiet, answer appears, smile grades it', () => {
  const f = new CardFlow();
  f.begin(0);
  assert.deepEqual(run(f, 0, 2, { face: true, speaking: false }), []);
  const armed = run(f, 2, 3, { face: true, speaking: true });
  assert.equal(armed[0][0], 'armed');
  const rev = run(f, 3, 5, { face: true, speaking: false });
  assert.equal(rev[0][0], 'revealed');
  assert.ok(rev[0][1] >= 3 + FLOW.quietToRevealS - 0.02 && rev[0][1] <= 3 + FLOW.quietToRevealS + 0.05);
  assert.equal(f.spokenFirst, true);
  const got = run(f, 5, 6, { face: true, smiling: true });
  assert.equal(got[0][0], 'got');
});

test('card flow: no smile within the window means again; lost face pauses the clock', () => {
  const f = new CardFlow();
  f.begin(0);
  run(f, 0, 1, { face: true, speaking: true });
  const shown = 1 + FLOW.quietToRevealS + 0.2;
  run(f, 1, shown, { face: true, speaking: false });
  assert.equal(f.state, 'revealed');
  assert.deepEqual(run(f, shown, 20, { face: false }), []);     // away from the camera: wait
  const ev = run(f, 20, 21 + FLOW.gradeWindowS, { face: true });
  assert.equal(ev[0][0], 'again');
});

test('card flow: brief blips do not add up while thinking', () => {
  const f = new CardFlow();
  f.begin(0);
  let t = 0;
  for (let k = 0; k < 10; k++) {                    // a 0.2 s blip every 2 s
    run(f, t, t + 0.2, { face: true, speaking: true });
    run(f, t + 0.2, t + 2, { face: true, speaking: false });
    t += 2;
  }
  assert.equal(f.state, 'ask');
});

test('keys: reveal and grade by hand; infinite window never times out', () => {
  const f = new CardFlow({ gradeWindowS: Infinity });
  f.begin(0);
  assert.equal(f.reveal(1), 'revealed');
  assert.equal(f.spokenFirst, false);
  assert.deepEqual(run(f, 1, 60, { face: true }, 0.2), []);
  assert.equal(f.grade(false), 'again');
});

test('lip activity still reads speech from a slow camera (2 landmark sets per second)', () => {
  const s = new SignalState();
  let t = 0;
  for (let i = 0; i < 12; i++) { t = i * 0.5; s.ingest({ face: { landmarks: [{ timestamp: t * 1e6, value: points(0.02) }] } }); }
  assert.equal(s.speaking, false, 'still mouth is quiet');
  for (let i = 0; i < 12; i++) { t += 0.5; s.ingest({ face: { landmarks: [{ timestamp: t * 1e6, value: points(i % 2 ? 0.02 : 0.12) }] } }); }
  assert.equal(s.byLips, true, 'mouth opening and closing at 2 fps reads as speaking');
});

// lips and flag as separate witnesses, the way the app reports them after calibration
const two = (activity, talking) => ({ face: true, lipsCalibrated: true, speakActivity: 0.08, activity, talking, byLips: activity >= 0.08, byFlag: talking, speaking: activity >= 0.08 || talking });

test('a talking flag stuck on delays the answer but cannot hide it', () => {
  const f = new CardFlow();
  f.begin(0);
  run(f, 0, 0.5, two(0.02, false));
  assert.equal(run(f, 0.5, 1.5, two(0.3, true))[0][0], 'armed');
  const ev = run(f, 1.5, 6, two(0.02, true));          // lips still, flag never drops
  assert.equal(ev[0][0], 'revealed');
  assert.ok(ev[0][1] < 4.2, 'within about 2.5 s');
});

test('a flag left on from before the card does not count as an answer', () => {
  const f = new CardFlow();
  f.begin(0);
  assert.deepEqual(run(f, 0, 10, two(0.02, true)), []);
  assert.equal(f.state, 'ask');
  assert.equal(run(f, 10, 11, two(0.3, true))[0][0], 'armed'); // moving lips still do
});

test('silent mouthing: lips alone keep the answer hidden until they stop', () => {
  const f = new CardFlow();
  f.begin(0);
  assert.deepEqual(run(f, 0, 8, two(0.3, false)).map((e) => e[0]), ['armed']);
  assert.equal(run(f, 8, 10, two(0.02, false))[0][0], 'revealed');
});

test('one noisy landmark set does not read as speaking', () => {
  const s = new SignalState();
  for (let k = 0; k < 30; k++) s.ingest(packet(k / 30, 1, () => (k === 20 ? 0.05 : 0.01)));
  assert.equal(s.byLips, false);
});

const smile = (activity, happy) => ({ ...two(activity, false), happy, smiling: happy >= 30 });

test('smiling alone never opens a card, even with a wide smile', () => {
  const f = new CardFlow();
  f.begin(0);
  // measured on a real webcam: the lips move for a moment before HAPPY catches up
  const events = [...run(f, 0, 0.3, smile(0.35, 0)), ...run(f, 0.3, 2, smile(0.3, 85)), ...run(f, 2, 6, smile(0.02, 60))];
  assert.ok(!events.some((e) => e[0] === 'revealed'), JSON.stringify(events));
  const late = new CardFlow();
  late.begin(0);
  const e2 = [...run(late, 0, 0.6, smile(0.35, 0)), ...run(late, 0.6, 1, smile(0.3, 85)), ...run(late, 1, 6, smile(0.02, 60))];
  assert.deepEqual(e2.map((e) => e[0]), ['armed', 'smiled']);
});

test('an answer followed by a grin still opens the card', () => {
  const f = new CardFlow();
  f.begin(0);
  run(f, 0, 1.5, smile(0.3, 0));
  assert.equal(run(f, 1.5, 4, smile(0.02, 80))[0][0], 'revealed');
});

test('a smile from before the reveal does not grade the card; a new one does', () => {
  const f = new CardFlow();
  f.begin(0);
  f.reveal(1);
  assert.deepEqual(run(f, 1, 3, smile(0.02, 80)), []);
  run(f, 3, 3.5, smile(0.02, 0));
  assert.equal(run(f, 3.5, 5, smile(0.02, 80))[0][0], 'got');
});

test('readings taken before the card appeared are ignored', () => {
  const f = new CardFlow();
  f.begin(10);
  assert.deepEqual(run(f, 5, 10, two(0.3, true)), []);
  assert.equal(f.spoke, 0);
});

test('calibration refuses when the lips moved during the quiet part', () => {
  const s = new SignalState(), c = new Calibration();
  for (let t = 0; t < 9; t += 0.1) { s.ingest(packet(t, 3, speechGap, { talking: t > 4 })); c.add(t < 4 ? 'quiet' : 'speak', s.snapshot()); }
  const r = c.result();
  assert.equal(r.ok, false);
  assert.ok(r.problems.includes('moved'), JSON.stringify(r));
});

test('a pause inside an answer does not open the card, even when the talking flag misses the rest', () => {
  const f = new CardFlow();
  f.begin(0);
  run(f, 0, 1, two(0.3, true));
  run(f, 1, 2, two(0.02, false));                     // a one-second pause for thought
  assert.deepEqual(run(f, 2, 3, two(0.3, false)), []); // more words, flag silent
  const ev = run(f, 3, 6, two(0.02, false));
  assert.equal(ev[0][0], 'revealed');
  assert.ok(ev[0][1] >= 3 + FLOW.quietToRevealS - 0.05, String(ev[0][1]));
});

test('standard settings (after a failed calibration) separate a still mouth from speech', () => {
  const s = new SignalState();
  s.setThresholds(STANDARD);
  for (let t = 0; t < 3; t += 0.1) s.ingest(packet(t, 3, () => 0.02, { talking: false }));
  assert.equal(s.snapshot().byLips, false);
  let seen = false;
  for (let t = 3; t < 6; t += 0.1) { s.ingest(packet(t, 3, speechGap, { talking: false })); seen = seen || s.snapshot().byLips; }
  assert.equal(seen, true);
});

test('calibration still works at five readings a second', () => {
  const s = new SignalState(), c = new Calibration();
  for (let t = 0; t < 9; t += 0.2) { s.ingest(packet(t, 1, t > 4 ? speechGap : () => 0.02, { talking: t > 4 })); c.add(t < 4 ? 'quiet' : 'speak', s.snapshot()); }
  const r = c.result();
  assert.ok(!r.problems.includes('lips') && !r.problems.includes('moved') && !r.problems.includes('face'), JSON.stringify(r));
});

test('calibration knows whether the counting showed lip movement, and can keep only its latest part', () => {
  const c = new Calibration();
  for (let i = 0; i < 40; i++) c.add('quiet', { face: true, activity: 0.02 });
  for (let i = 0; i < 60; i++) c.add('speak', { face: true, activity: 0.02, at: i / 10 });
  assert.equal(c.sawLips(), false);                    // like the flat webcam round of 24 Dec
  for (let i = 60; i < 110; i++) c.add('speak', { face: true, activity: 0.2, at: i / 10 });
  assert.equal(c.wasStill(), true);
  c.keepFrom('speak', 5);
  assert.equal(c.data.speak.length, 60);
  assert.equal(c.sawLips(0.4), true);
});

test('a tracker stuck on one set of points is not a face; it recovers when the points move', () => {
  const s = new SignalState();
  for (let i = 0; i < 10; i++) s.ingest(packet(i / 3, 10, quietGap));
  assert.equal(s.face, true);
  for (let i = 10; i < 20; i++) s.ingest(packet(i / 3, 10, () => 0.0097));
  assert.equal(s.face, false); assert.equal(s.stuck(), true);
  s.ingest(packet(20 / 3, 10, quietGap));
  assert.equal(s.face, true); assert.equal(s.stuck(), false);
});
