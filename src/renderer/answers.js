// answers.js: turns a written answer ("The sinoatrial (SA) node") into the ways a person
// would say it ("sinoatrial node", "S A node"), for the on-device word check in Speak mode.
// Pure logic, tested with node:test.

'use strict';

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function under100(n) { return n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : ''); }

// 206 -> "two hundred and six", "two hundred six", "two oh six"
function sayNumber(n) {
  if (n < 100) return [under100(n)];
  if (n < 1000) {
    const h = Math.floor(n / 100), r = n % 100;
    if (!r) return [`${ONES[h]} hundred`];
    const short = r < 10 ? [`${ONES[h]} oh ${ONES[r]}`, `${ONES[h]} zero ${ONES[r]}`] : [`${ONES[h]} ${under100(r)}`];
    return [`${ONES[h]} hundred and ${under100(r)}`, `${ONES[h]} hundred ${under100(r)}`, ...short];
  }
  if (n < 10000) {
    const k = Math.floor(n / 1000), r = n % 1000, out = [];
    if (!r) out.push(`${ONES[k]} thousand`);
    else for (const s of sayNumber(r)) out.push(`${ONES[k]} thousand ${s}`);
    if (n % 1000 >= 100 && n % 100) out.push(`${under100(Math.floor(n / 100))} ${n % 100 < 10 ? 'oh ' : ''}${under100(n % 100)}`); // years
    return out;
  }
  return [String(n).split('').map((d) => ONES[+d]).join(' ')];
}

const LEAD = /^(?:the|a|an|in the|in a|in|at the|at|on the|on|to the|by the|it is|its)\s+/i;
// After a comma, these start a detail ("Insulin, from the beta cells..."), not another item.
const DETAIL = /^(?:about|around|approximately|from|in|at|on|by|which|that|because|with|for|of|so|when|where|or so|i\.?e|e\.?g|usually|mostly)\b/i;
const UNITS = /\b(?:mm ?hg|ml|mg|kg|km|cm|mm|hz|kj|kcal|°c|%)(?=\W|$)/gi;
const cross = (lists) => lists.reduce((acc, l) => acc.flatMap((a) => l.map((b) => (a + ' ' + b).trim())), ['']).slice(0, 24);

// One plain piece of text (no brackets, no list) -> spoken variants.
function sayPiece(text) {
  let s = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(UNITS, ' ').replace(/[’']/g, "'").trim();
  s = s.replace(/^[\s.,;:!?-]+|[\s.,;:!?-]+$/g, '');
  while (LEAD.test(s)) s = s.replace(LEAD, '');
  if (!s) return [];
  if (/^[A-Z][a-z]?$/.test(s)) return [s.toUpperCase().split('').join(' ')]; // Na, K: said as letters
  const words = s.split(/[\s-]+/).filter(Boolean).map((w) => {
    const frac = w.match(/^(\d+)\/(\d+)$/);
    if (frac) return cross([sayNumber(+frac[1]), ['over', 'by'], sayNumber(+frac[2])]);
    const bare = w.replace(/[^\p{L}\p{N}']/gu, '');
    if (!bare) return [''];
    if (/^\d+$/.test(bare)) return sayNumber(+bare);
    if (/^[A-Z0-9]{2,5}$/.test(bare) && /[A-Z]/.test(bare)) return [bare.split('').map((c) => (/\d/.test(c) ? ONES[+c] : c)).join(' ')];
    return [bare];
  });
  return cross(words);
}

// All the ways to say an answer. Every one of them is enough on its own.
function spokenForms(answer) {
  const text = String(answer || '').trim();
  const out = new Set();
  const add = (list) => { for (const x of list) { const v = x.replace(/\s+/g, ' ').trim(); if (v) out.add(v); } };

  // "Thick: myosin. Thin: actin" -> both values, in either order
  const labelled = [...text.matchAll(/([^:.;,]+):\s*([^:.;,]+)/g)];
  if (labelled.length > 1) {
    const vals = labelled.map((m) => sayPiece(m[2])[0]).filter(Boolean);
    const full = labelled.map((m) => (sayPiece(m[1])[0] || '') + ' ' + (sayPiece(m[2])[0] || ''));
    add([vals.join(' '), vals.join(' and '), [...vals].reverse().join(' '), [...vals].reverse().join(' and '), full.join(' '), full.join(' and ')]);
    return [...out];
  }

  const outside = text.replace(/\s*\([^)]*\)/g, '');
  const parts = outside.split(/\s*[,;]\s*/).filter(Boolean);
  if (parts.length > 1 && !parts.slice(1).every((p) => DETAIL.test(p))) {
    // a real list: all items, as written
    const each = parts.map((p) => sayPiece(p.replace(/^(?:and|or)\s+/i, '')).slice(0, 2));
    if (each.every((x) => x.length)) { add(cross(each)); add([each.slice(0, -1).map((x) => x[0]).join(' ') + ' and ' + each[each.length - 1][0]]); }
  } else {
    add(sayPiece(parts[0] || ''));
    if (parts.length > 1) add(sayPiece(parts.join(' ')).slice(0, 2));
  }
  // Brackets hold another name: "Salivary amylase (ptyalin)", "The sinoatrial (SA) node"
  for (const m of text.matchAll(/\(([^)]+)\)/g)) {
    const before = text.slice(0, m.index).trim(), after = text.slice(m.index + m[0].length).trim().replace(/^[.,;:]+/, '');
    if (after) add(sayPiece(before.replace(/\S+$/, m[1]) + ' ' + after)); // replaces the word before it
    else add(sayPiece(m[1]));
  }
  return [...out];
}

// Everyday words that compete with the answers in the word check. Mumbling and small talk then
// land here instead of being squeezed into the nearest answer, also in a deck of two cards.
const RIVALS = Object.freeze(['blah blah', 'blah blah blah', 'mumble mumble', 'I don\'t know', 'I have no idea', 'no idea', 'what was it', 'let me think',
  'wait a minute', 'hold on', 'okay', 'okay okay', 'yes', 'no', 'maybe', 'hello', 'hello hello', 'testing one two three', 'one two three', 'next', 'next one please',
  'something', 'something else', 'my name is', 'this is', 'I am', 'I think', 'and then', 'the other one', 'some kind of', 'is it', 'banana', 'apple', 'mango', 'orange',
  'water', 'table', 'window', 'yesterday', 'tomorrow', 'morning', 'evening', 'pretty good', 'very nice', 'thank you', 'sorry', 'again', 'come on', 'what is this',
  'who knows', 'la la la', 'ba ba ba', 'ma ma ma', 'da da da', 'na na na', 'ho hum', 'hmm', 'ah', 'oh', 'uh huh', 'rhubarb rhubarb', 'lorem ipsum', 'the quick brown fox',
  'animal', 'number', 'colour', 'music', 'mother', 'father', 'people', 'money', 'after that', 'before that', 'all of them', 'none of them', 'forget it', 'never mind']);

// "one forty by ninety" is close to "one twenty by eighty": nearby numbers compete as well.
function nearbyNumbers(answer) {
  const out = new Set();
  const m = String(answer).replace(/\([^)]*\)/g, '').match(/^\W*(\d+)(?:\/(\d+))?/);
  if (!m) return [];
  const a = +m[1], b = m[2] == null ? null : +m[2];
  for (const d of [-20, -10, -6, -5, -4, -3, -2, -1, 1, 2, 3, 4, 5, 6, 10, 20, 30, 100]) {
    if (a + d < 0) continue;
    if (b == null) for (const s of sayNumber(a + d)) out.add(s);
    else if (d % 10 === 0) for (const e of [0, 10, -10]) if (b + e > 0) for (const s of cross([sayNumber(a + d), ['over', 'by'], sayNumber(b + e)])) out.add(s);
  }
  for (const s of spokenForms(answer)) out.delete(s);
  return [...out];
}

// What the recognizer listens for: every card's spoken forms, plus "*" for the rivals.
function vocabulary(cards) {
  const v = {}, taken = new Set();
  for (const c of cards) { v[c.id] = spokenForms(c.a); for (const s of v[c.id]) taken.add(s.toLowerCase()); }
  const rivals = new Set([...RIVALS, ...cards.flatMap((c) => nearbyNumbers(c.a))]);
  v['*'] = [...rivals].filter((s) => !taken.has(s.toLowerCase()));
  return v;
}

module.exports = { spokenForms, sayNumber, nearbyNumbers, vocabulary, RIVALS };
