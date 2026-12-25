'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spokenForms, sayNumber, nearbyNumbers, vocabulary } = require('../src/renderer/answers');
const { WordCheck } = require('../src/renderer/words');
const { CardFlow } = require('../src/renderer/detector');

test('spoken forms: brackets, abbreviations, details, lists, numbers', () => {
  assert.deepEqual(spokenForms('The sinoatrial (SA) node'), ['sinoatrial node', 'S A node']);
  assert.deepEqual(spokenForms('Salivary amylase (ptyalin)'), ['Salivary amylase', 'ptyalin']);
  assert.equal(spokenForms('Insulin, from the beta cells of the islets of Langerhans')[0], 'Insulin');
  assert.ok(!spokenForms('red, green and blue').includes('red'), 'one item of a list is not the answer');
  assert.ok(spokenForms('Thick: myosin. Thin: actin').includes('myosin and actin'));
  assert.ok(!spokenForms('Thick: myosin. Thin: actin').includes('myosin'));
  assert.ok(spokenForms('120/80 mm Hg').includes('one twenty by eighty'));
  assert.deepEqual(spokenForms('Brasília'), ['Brasilia']);
  assert.deepEqual(spokenForms('Na'), ['N A']);
  assert.deepEqual(spokenForms(''), []);
  assert.ok(sayNumber(206).includes('two hundred and six'));
  assert.ok(sayNumber(1947).includes('nineteen forty seven'));
});

test('vocabulary: nearby numbers compete, never the answer itself', () => {
  assert.equal(nearbyNumbers('206').right, '206');
  assert.ok(nearbyNumbers('206').others.includes('207') && !nearbyNumbers('206').others.includes('206'));
  assert.equal(nearbyNumbers('120/80 mm Hg').right, '120 over 80');
  assert.ok(nearbyNumbers('120/80 mm Hg').others.includes('130 over 80'));
  assert.equal(nearbyNumbers('The liver'), null);
  const v = vocabulary([{ id: 'a', a: '206' }, { id: 'b', a: 'Water' }]);
  assert.deepEqual(v.answers.b, ['Water']); assert.deepEqual(Object.keys(v.near), ['a']);
});

const T0 = 1e12;
function check(movingFrom, movingTo, card = 'a') {
  const w = new WordCheck(); w.setCard(card, T0);
  for (let t = T0; t <= T0 + 6000; t += 40) w.sawLips(t, t >= T0 + movingFrom && t <= T0 + movingTo);
  return w;
}
const phrase = (id, conf, start = T0 + 2000, ms = 800) => ({ k: 'heard', start, ms, alts: [[id, conf, 'liver']] });
const NOW = T0 + 2000 + 800 + 600;

test('the right words count only from your own lips', () => {
  let w = check(1900, 2900); assert.equal(w.heard(phrase('a', 0.6), NOW), null); assert.equal(w.tick(NOW).type, 'right');
  w = check(-1, -1); w.heard(phrase('a', 0.9), NOW); assert.equal(w.tick(NOW).type, 'notyou');
  assert.equal(w.tick(NOW), null, 'decided once');
});

test('a short answer inside a long noisy phrase counts; the talking flag alone does not', () => {
  const run = (from, to, byLips) => {
    const w = new WordCheck(); w.setCard('a', T0);
    for (let t = T0; t <= T0 + 7000; t += 40) { const m = t >= T0 + from && t <= T0 + to; w.sawLips(t, m, m && byLips); }
    w.heard(phrase('a', 0.8, T0 + 1000, 5000), T0 + 6600);
    return w.tick(T0 + 6600).type;
  };
  assert.equal(run(4500, 5300, true), 'right');
  assert.equal(run(4500, 5300, false), 'notyou');
  assert.equal(run(4500, 4700, true), 'notyou', 'a twitch is not an answer');
});

test('other answers, other words and late results do not open the card', () => {
  const w = check(1900, 2900);
  assert.equal(w.heard(phrase('b', 0.7), NOW).type, 'other');
  assert.equal(w.heard(phrase('*', 0.9), NOW).type, 'unclear');
  assert.equal(w.heard({ ...phrase('a', 0.9), for: 'b' }, NOW), null, 'checked against a card that is gone');
  assert.equal(w.tick(NOW), null);
});

test('late camera readings are waited for; words from before the card are ignored', () => {
  const w = new WordCheck(); w.setCard('a', T0);
  w.sawLips(T0 + 1000, false); w.heard(phrase('a', 0.6), NOW);
  assert.equal(w.tick(NOW + 500), null);
  for (let t = T0 + 1500; t < T0 + 3000; t += 100) w.sawLips(t, true);
  assert.equal(w.tick(NOW + 1000).type, 'right');
  w.setCard('a', T0 + 5000); assert.equal(w.heard(phrase('a', 0.9), NOW), null); assert.equal(w.tick(NOW + 9000), null);
});

test('no camera readings at all: not a pass', () => {
  const w = new WordCheck(); w.setCard('a', T0); w.heard(phrase('a', 0.9), NOW);
  assert.equal(w.tick(NOW + 1000), null); assert.equal(w.tick(NOW + 4100).type, 'nolips');
});

test('a wrong audio clock falls back to the arrival time', () => {
  const w = check(1900, 2900); w.heard(phrase('a', 0.6, T0 + 60000), NOW);
  assert.equal(w.tick(NOW).type, 'right');
});

const sig = (moving, extra = {}) => ({ face: true, lipsCalibrated: true, speakActivity: 0.1, activity: moving ? 0.4 : 0.01, speaking: moving, byLips: moving, byFlag: moving, talking: moving, smiling: false, happy: 1, ...extra });
function run(f, from, to, s) { const ev = []; for (let t = from; t < to; t += 0.05) { const e = f.tick(t, s); if (e) ev.push(e); } return ev; }

test('Speak mode: mumbling never opens a card, the right words do', () => {
  const f = new CardFlow({ needWords: true }); f.begin(0);
  assert.deepEqual(run(f, 0, 0.5, sig(false)), []);
  assert.deepEqual(run(f, 0.5, 3, sig(true)), ['armed']);
  assert.deepEqual(run(f, 3, 8, sig(false)), ['unheard']);
  assert.equal(f.state, 'ask');
  run(f, 8, 9, sig(true)); f.heard = true;
  assert.deepEqual(run(f, 9, 10, sig(false)), ['revealed']);
  assert.equal(f.spokenFirst, true);
  assert.deepEqual(run(f, 10.3, 13, sig(false, { smiling: true, happy: 90 })), ['got']);
});

test('Speak mode: after Space, a smile cannot vouch for unheard words; Y still can', () => {
  const f = new CardFlow({ needWords: true }); f.begin(0); run(f, 0, 1, sig(false)); f.reveal(1);
  assert.deepEqual(run(f, 1, 8, sig(false, { smiling: true, happy: 90 })), []);
  assert.equal(f.grade(true), 'got');
});

test('sound only: the words are enough, and only when chosen', () => {
  const w = check(-1, -1); w.o.soundOnly = true; w.heard(phrase('a', 0.6), NOW);
  assert.equal(w.tick(NOW).type, 'right');
  assert.equal(new WordCheck().o.soundOnly, false);
});
