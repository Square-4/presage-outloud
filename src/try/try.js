// try.js: "Try to cheat the flashcard", the no-install page (docs/index.html). There is no camera and no SDK
// here: the buttons play made-up lip readings and phrases into the app's real Speak-mode rule (WordCheck).
'use strict';
const { WordCheck } = require('../renderer/words');

const CARDS = [
  { q: 'Which hormone lowers blood glucose?', a: 'Insulin', say: 'insulin' },
  { q: 'Which structure is the natural pacemaker of the human heart?', a: 'The sinoatrial (SA) node', say: 'sinoatrial node' },
  { q: 'What is the capital of Australia?', a: 'Canberra', say: 'canberra' },
];
// Which sensor sees what, for each button. `lips`: do yours move? `words`: does the sound fit the answer?
const ACTS = {
  mumble: { who: 'You', text: () => 'mmm hmm brrble', lips: true, words: false },
  phone: { who: 'Your phone', text: (c) => c.say, lips: false, words: true },
  say: { who: 'You', text: (c) => c.say, lips: true, words: true },
};
const PHRASE_MS = 1100, STEP_MS = 40, CHECK_MS = 450;

const $ = (id) => document.getElementById(id);
const check = new WordCheck();
let at = 0, act = null, open = false, stopped = 0, busy = false;
const trace = new Array(90).fill(0.05);

function lamp(id, state, text) { $(id).className = 'lamp ' + state; $(id + '-text').textContent = text; }
function idle() { lamp('words', '', 'Listening'); lamp('lips', '', 'Watching'); }
function msg(html) { $('msg').innerHTML = html; }
function buttons() {
  for (const k of Object.keys(ACTS)) $('do-' + k).disabled = busy || open;
  $('do-smile').hidden = !open; $('acts').hidden = open;
  $('do-smile').disabled = busy;
}

function show(i) {
  at = i % CARDS.length; open = false; busy = false; act = null;
  const c = CARDS[at];
  $('q').textContent = c.q; $('a').textContent = c.a; $('a').setAttribute('aria-hidden', 'true');
  $('card').className = 'card'; $('fog').textContent = "Say it. I'm listening and watching.";
  $('bubble').hidden = true; $('mouth').classList.remove('smile');
  check.setCard('c' + at, Date.now()); idle(); buttons();
  msg(i ? 'New card. Try to get the answer without knowing it.' : 'Try to open this card. Start by cheating.');
}

function play(name) {
  if (busy || open) return;
  const a = ACTS[name], c = CARDS[at], t0 = Date.now();
  busy = true; act = { ...a, t0 }; buttons(); idle(); msg('');
  $('bubble').hidden = false; $('bubble').className = 'bubble ' + name;
  $('bubble').textContent = `${a.who}: “${a.text(c)}”`;
  setTimeout(() => {
    act = null;
    setTimeout(() => {
      const now = Date.now(), id = 'c' + at;
      const direct = check.heard({ k: 'heard', for: id, start: t0, ms: PHRASE_MS, alts: [[a.words ? id : '*', a.words ? 0.8 : 0.1, a.text(c)]] }, now);
      decide(direct || check.tick(now), a);
    }, CHECK_MS);
  }, PHRASE_MS);
}

function decide(r, a) {
  busy = false; $('bubble').hidden = true;
  const right = r && r.type === 'right', stranger = r && r.type === 'notyou';
  lamp('words', right || stranger ? 'yes' : 'no', right || stranger ? 'Right answer' : 'Not the answer');
  lamp('lips', a.lips ? 'yes' : 'no', a.lips ? 'Moving' : 'Still');
  if (right) {
    open = true; $('card').className = 'card revealed'; $('a').removeAttribute('aria-hidden');
    msg('Right words, from your own lips. <b>Smile if you got it!</b>');
  } else {
    stopped++; $('count').textContent = stopped === 1 ? '1 cheat stopped' : `${stopped} cheats stopped`;
    $('card').className = 'card nope';
    msg(stranger ? 'I heard the right answer, but <b>your lips weren\'t moving</b>. Say it yourself.'
      : 'I saw you talking, but <b>I didn\'t hear the answer</b>.');
  }
  buttons();
  if (open) $('do-smile').focus();
}

function smile() {
  if (busy || !open) return;
  busy = true; buttons(); $('mouth').classList.add('smile'); $('card').className = 'card revealed got';
  msg('Got it. The card comes back tomorrow.');
  setTimeout(() => show(at + 1), 1700);
}

// The made-up lip readings: 25 a second, like the SDK's, into the real rule and into the drawing.
setInterval(() => {
  const now = Date.now(), moving = !!(act && act.lips);
  check.sawLips(now, moving);
  const gap = moving ? 0.35 + 0.6 * Math.abs(Math.sin((now - act.t0) / 95) * Math.cos((now - act.t0) / 240)) : 0.05 + Math.random() * 0.03;
  trace.push(gap); trace.shift();
  $('inner').setAttribute('ry', (1 + gap * 15).toFixed(1));
  $('outer').setAttribute('ry', (13 + gap * 13).toFixed(1));
  $('trace').setAttribute('points', trace.map((v, i) => `${(i / (trace.length - 1) * 200).toFixed(1)},${(38 - v * 34).toFixed(1)}`).join(' '));
}, STEP_MS);

for (const k of Object.keys(ACTS)) $('do-' + k).onclick = () => play(k);
$('do-smile').onclick = smile;
show(0);
