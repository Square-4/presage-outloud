'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Phrases, RATE } = require('../src/speech/phrases');
const { Matcher, FIT, norm } = require('../src/speech/matcher');
const { FILES, present, download } = require('../src/speech/model');

// A room with some hiss; voice is a loud tone. parts: [seconds, amplitude]
function room(parts) {
  const out = [];
  let r = 1;
  for (const [sec, amp] of parts) for (let i = 0; i < sec * RATE; i++) { r = (r * 16807) % 2147483647; out.push(amp * Math.sin(i * 0.2) + (r / 2147483647 - 0.5) * 0.004); }
  return Float32Array.from(out);
}
function cut(audio, t0 = 1e12) {
  const got = [], p = new Phrases((x) => got.push(x));
  for (let i = 0; i < audio.length; i += 1600) p.push(audio.slice(i, i + 1600), t0 + ((i + 1600) / RATE) * 1000);
  return got;
}

test('phrases: two words with a pause are two phrases, timed on the clock', () => {
  const got = cut(room([[2, 0], [0.8, 0.1], [1, 0], [0.6, 0.1], [1, 0]]));
  assert.equal(got.length, 2);
  assert.ok(Math.abs(got[0].start - (1e12 + 2000)) < 100 && Math.abs(got[0].ms - 800) < 100, JSON.stringify([got[0].start - 1e12, got[0].ms]));
  assert.ok(Math.abs(got[1].start - (1e12 + 3800)) < 100);
  assert.ok(got[0].audio.length > 0.9 * RATE && got[0].audio.length < 1.6 * RATE);
});

test('phrases: silence, a click and a steady hum are not speech; a quiet voice is', () => {
  assert.equal(cut(room([[4, 0]])).length, 0);
  assert.equal(cut(room([[2, 0], [0.06, 0.3], [2, 0]])).length, 0);
  assert.ok(cut(room([[12, 0.02]])).length <= 1, 'a hum becomes the room');
  assert.equal(cut(room([[2, 0], [0.7, 0.012], [1, 0]])).length, 1);
});

test('phrases: endless talk is cut into pieces', () => {
  const syllables = Array.from({ length: 40 }, () => [[0.22, 0.1], [0.12, 0]]).flat();
  assert.ok(cut(room([[2, 0], ...syllables, [1, 0]])).length >= 2);
});

// A pretend model: score = how unlikely each text is, by a table for this sound.
function fake(table, text = 'something') {
  const asked = [];
  return { asked, encode: async (a) => (a.length === 32000 ? 'quiet' : 'sound'), transcribe: async () => text,
    score: async (h, texts) => { asked.push(...texts); return texts.map((t) => (h === 'quiet' ? -40 : table[t] ?? -38)); } };
}
const answers = { a: ['sinoatrial node', 'S A node'], b: ['Insulin'], n: ['two hundred and six'] };
const near = { n: { right: '206', others: ['205', '216'] } };
const sound = new Float32Array(8000);

test('matcher: the card\'s answer in any of its forms, not other words', async () => {
  assert.equal((await new Matcher(fake({ 'S A node': -6 })).match(sound, 'a', answers, near)).id, 'a');
  const no = await new Matcher(fake({}, 'blah blah')).match(sound, 'a', answers, near);
  assert.equal(no.id, '*'); assert.equal(no.text, 'blah blah'); assert.ok(no.fit < FIT);
  assert.equal((await new Matcher(fake({}, 'The insulin.')).match(sound, 'a', answers, near)).id, 'b');
});

test('matcher: a middling fit loses to a plainly heard other answer; "um" in front is allowed', async () => {
  const mid = { 'sinoatrial node': -16 }; // fit 0.6
  assert.equal((await new Matcher(fake(mid, 'Insulin')).match(sound, 'a', answers, near)).id, 'b');
  assert.equal((await new Matcher(fake(mid, 'senor train node')).match(sound, 'a', answers, near)).id, 'a');
  assert.equal((await new Matcher(fake({ 'sinoatrial node': -24, 'um sinoatrial node': -9 })).match(sound, 'a', answers, near)).id, 'a');
});

test('matcher: 216 is not 206', async () => {
  const said = (n) => new Matcher(fake({ 'two hundred and six': -8, [n]: -2, 206: n === '206' ? -2 : -5 }));
  assert.equal((await said('206').match(sound, 'n', answers, near)).id, 'n');
  const wrong = await said('216').match(sound, 'n', answers, near);
  assert.equal(wrong.id, '*'); assert.equal(wrong.text, '216');
});

test('norm drops lead-in words and punctuation', () => {
  assert.equal(norm("It's the Liver."), 'liver'); assert.equal(norm('Um, the nephron'), 'nephron');
});

test('model download: a wrong checksum leaves no usable file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'outloud-model-'));
  try {
    const bad = async () => ({ ok: true, body: [Buffer.alloc(10)] });
    await assert.rejects(download(() => {}, dir, bad), /checksum/);
    await assert.rejects(download(() => {}, dir, async () => ({ ok: false, status: 503 })), /503/);
    assert.deepEqual(fs.readdirSync(dir), []); assert.equal(present(dir), false);
    assert.ok(FILES.every((f) => /^[0-9a-f]{64}$/.test(f.sha)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
