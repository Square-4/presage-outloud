const test = require('node:test');
const assert = require('node:assert');
const { parseDeck, buildSession, grade, SessionQueue, DAY, countDue, addLocalDays } = require('../src/renderer/deck');

const TEXT = '# title: Demo\n# about: x\nQ1 | A1\nQ2 :: A2\nbad line\nQ1 | dup\n\nQ3|A3\n';

test('parses both separators, skips junk and duplicates', () => {
  const d = parseDeck(TEXT, 'demo');
  assert.equal(d.title, 'Demo');
  assert.deepEqual(d.cards.map((c) => [c.q, c.a]), [['Q1', 'A1'], ['Q2', 'A2'], ['Q3', 'A3']]);
  assert.equal(d.skipped, 2);
});

test('answers may contain a pipe after the first separator', () => {
  const d = parseDeck('Ratio? | 1 | 2\n', 'x');
  assert.equal(d.cards[0].a, '1 | 2');
});

test('leitner: right moves up a box, wrong resets and is due now', () => {
  const d = parseDeck(TEXT, 'demo');
  const now = 1_000_000;
  let p = grade({}, 'demo', d.cards[0].id, true, now);
  assert.deepEqual(p.demo[d.cards[0].id], { box: 1, due: addLocalDays(now, 1) });
  p = grade(p, 'demo', d.cards[0].id, true, now);
  assert.equal(p.demo[d.cards[0].id].box, 2);
  p = grade(p, 'demo', d.cards[0].id, false, now);
  assert.deepEqual(p.demo[d.cards[0].id], { box: 0, due: now });
});

test('session puts due cards before new ones and skips not-yet-due', () => {
  const d = parseDeck(TEXT, 'demo');
  const now = 5 * DAY;
  let p = grade({}, 'demo', d.cards[0].id, true, now);       // due tomorrow
  p = grade(p, 'demo', d.cards[2].id, false, now - 1);        // due now
  const s = buildSession(d, p, now, 10);
  assert.deepEqual(s.map((c) => c.q), ['Q3', 'Q2']);
  assert.deepEqual(countDue(d, p, now), { due: 1, fresh: 1, total: 3 });
});

test('missed card returns later in the round, then is given up after 3 tries', () => {
  const cards = [{ id: 'a', q: 'a' }, { id: 'b', q: 'b' }, { id: 'c', q: 'c' }, { id: 'd', q: 'd' }, { id: 'e', q: 'e' }];
  const q = new SessionQueue(cards, { gap: 3, maxTries: 3 });
  q.answer(false, true); // a missed
  assert.deepEqual(q.queue.map((x) => x.card.id), ['b', 'c', 'd', 'a', 'e']);
  q.answer(true, true); q.answer(true, true); q.answer(true, true); // b c d
  assert.equal(q.current.id, 'a');
  q.answer(true, true);
  q.answer(true, false); // e revealed without speaking
  assert.equal(q.remaining, 0);
  assert.deepEqual(q.summary(), { cards: 5, firstTry: 4, later: 1, missed: 0, spoken: 4 });
  const q2 = new SessionQueue([{ id: 'x' }], { maxTries: 3 });
  q2.answer(false); q2.answer(false); q2.answer(false);
  assert.equal(q2.remaining, 0);
  assert.equal(q2.summary().missed, 1);
});

test('due dates fall at the start of a local day: graded at 9 pm, due the next morning', () => {
  const evening = new Date(2026, 11, 24, 21, 0, 0).getTime();
  const p = grade({}, 'x', 'c', true, evening);
  assert.equal(p.x.c.due, new Date(2026, 11, 25, 0, 0, 0).getTime());
  const nextEvening = new Date(2026, 11, 25, 20, 0, 0).getTime();
  assert.equal(countDue({ id: 'x', cards: [{ id: 'c' }] }, p, nextEvening).due, 1);
});

test('parser: spaced :: wins over a :: inside the question, # cards, list markers', () => {
  const d = parseDeck('std::move does what? :: casts to an rvalue\n#include adds what? | a header\n# just a comment | not a card\n- Capital of Peru | Lima\n', 'x');
  assert.deepEqual(d.cards.map((c) => [c.q, c.a]), [['std::move does what?', 'casts to an rvalue'], ['#include adds what?', 'a header'], ['Capital of Peru', 'Lima']]);
});
