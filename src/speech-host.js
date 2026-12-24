// speech-host.js: Speak mode's word check, in its own background process (Electron
// utilityProcess). The window sends it the microphone's sound; it cuts out each phrase, asks the
// speech model how well it fits the card's answer, answers, and forgets the sound. Nothing is
// written to disk or sent anywhere.
//
// In:  { cmd: 'load', dir }, { cmd: 'start', dir, answers, near, wav? }, { cmd: 'card', id }, { cmd: 'audio', pcm, end }, { cmd: 'stop' }
// Out: { k: 'ready' | 'listening' | 'sound' | 'level' | 'heard' | 'stopped' | 'error', ... }

'use strict';

const fs = require('node:fs');
const { loadMoonshine } = require('./speech/moonshine');
const { Matcher } = require('./speech/matcher');
const { Phrases, RATE } = require('./speech/phrases');

const port = process.parentPort;
const post = (m) => { try { port.postMessage(m); } catch { /* parent gone */ } };

let matcher = null, deck = null, card = null, on = false, session = 0, timer = null;
let queue = [], busy = false, lastLevel = 0, told = false;

const phrases = new Phrases((p) => {
  told = false;
  if (!card) return;
  queue.push({ ...p, card, session });
  if (queue.length > 2) queue.shift(); // fall behind and the oldest phrase goes, never the newest
  work();
});

async function work() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const p = queue.shift();
    if (p.session !== session || p.card !== card) continue; // the card changed meanwhile
    try {
      const t0 = Date.now();
      let r = await matcher.match(p.audio, p.card, deck.answers, deck.near);
      // "blah blah... sinoatrial node" in one breath: listen to the last part again
      const tail = 2.2 * RATE;
      if (r && r.id !== p.card && p.audio.length > tail * 1.4) {
        const t = await matcher.match(p.audio.slice(-tail), p.card, deck.answers, deck.near);
        if (t.id === p.card) { r = t; p.start += p.ms - Math.min(p.ms, 2000); p.ms = Math.min(p.ms, 2000); }
      }
      if (r && on && p.session === session) post({ k: 'heard', for: p.card, start: p.start, ms: p.ms, took: Date.now() - t0, alts: [[r.id, +r.fit.toFixed(3), r.text]] });
    } catch (e) { post({ k: 'error', name: 'WordCheck', message: String((e && e.message) || e) }); }
  }
  busy = false;
}

// Get the current card's texts ready before anything is said.
async function setCard(id) {
  card = id;
  if (matcher && deck && deck.answers[id]) await matcher.baseline(deck.answers[id].slice(0, 6)).catch(() => {});
}

function hear(pcm, end) {
  if (!on) return;
  phrases.push(pcm, end);
  if (phrases.speaking && !told) { told = true; post({ k: 'sound' }); }
  if (Date.now() - lastLevel > 90) { lastLevel = Date.now(); post({ k: 'level', v: Math.round(phrases.level) }); }
}

function readWav(file) {
  const b = fs.readFileSync(file);
  let p = 12;
  while (b.toString('ascii', p, p + 4) !== 'data') p += 8 + b.readUInt32LE(p + 4);
  const n = Math.min(b.readUInt32LE(p + 4), b.length - p - 8) >> 1, out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = b.readInt16LE(p + 8 + 2 * i) / 32768;
  return out;
}

// Loading takes 2-4 s alone but half a minute next to the starting face model, so the app asks
// for it as soon as Speak is chosen, before the camera opens. No sound is involved.
let loading = null;
function load(dir) {
  if (!loading) loading = loadMoonshine(dir).then((model) => { matcher = new Matcher(model); post({ k: 'ready' }); }).catch((e) => { loading = null; throw e; });
  return loading;
}

async function start(m) {
  stop(false);
  const mine = ++session;
  deck = { answers: m.answers, near: m.near || {} };
  await load(m.dir);
  if (mine !== session) return;
  phrases.reset(); queue = []; told = false; on = true;
  if (card) await setCard(card);
  if (mine !== session) return;
  post({ k: 'listening', answers: Object.keys(deck.answers).length });
  if (m.wav) { // development only: a sound file, played at normal speed, instead of the microphone
    const all = readWav(m.wav), step = RATE / 10, t0 = Date.now();
    let at = 0;
    timer = setInterval(() => { while (at < all.length && (at / RATE) * 1000 < Date.now() - t0) { hear(all.slice(at, at + step), t0 + ((at + step) / RATE) * 1000); at += step; } }, 50);
  }
}

function stop(tell = true) {
  session++; on = false; queue = []; card = tell ? null : card;
  clearInterval(timer); timer = null;
  phrases.reset();
  if (tell) post({ k: 'stopped' });
}

const noModel = (err) => post({ k: 'error', name: 'NoModel', message: String((err && err.message) || err) });

port.on('message', (e) => {
  const m = e.data || {};
  if (m.cmd === 'audio') hear(m.pcm, m.end);
  else if (m.cmd === 'card') setCard(m.id);
  else if (m.cmd === 'stop') stop();
  else if (m.cmd === 'start') start(m).catch(noModel);
  else if (m.cmd === 'load') load(m.dir).catch(noModel);
});
